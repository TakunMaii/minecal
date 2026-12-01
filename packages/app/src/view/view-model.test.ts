/**
 * Month and year view tests.
 *
 * The month grid is where off-by-one errors live: the first day of a month is not
 * the first cell of the grid, the last week is partial, and a recurrence can put
 * a task on a padding day that belongs to the neighbouring month. The year view
 * has the opposite risk — it counts rather than lists, so a task must be counted
 * exactly once, in the right month, including every occurrence of a series.
 */

import { describe, expect, it } from 'vitest';

import { Hlc, OpBuilder, Replica, dayOfWeek } from '@minecal/shared';

import {
  buildMonthView,
  buildYearView,
  monthBounds,
  monthLabelFromKey,
  shiftMonth,
} from './view-model.ts';

function device(id = 'dev-1') {
  return new OpBuilder(id, new Hlc(1_000_000 * 1024));
}

/** A replica with the given tasks applied. */
function replicaWith(
  build: (b: OpBuilder) => ReturnType<OpBuilder['createTask']>[],
): Replica {
  const replica = new Replica();
  const b = device();
  for (const op of build(b)) replica.apply(op);
  return replica;
}

const WEEK_START_MONDAY = 1;

describe('month grid layout', () => {
  it('pads to whole weeks and is always six rows tall', () => {
    // December 2026 starts on a Tuesday and has 31 days, so it needs padding at
    // both ends. Every month must produce the same grid size.
    const replica = replicaWith(() => []);
    const view = buildMonthView(replica, '2026-12', '2026-12-15', WEEK_START_MONDAY);

    expect(view.weeks).toHaveLength(6);
    for (const week of view.weeks) expect(week).toHaveLength(7);
    expect(view.label).toBe('December 2026');
  });

  it('starts the grid on the configured first day of the week', () => {
    const replica = replicaWith(() => []);

    const monday = buildMonthView(replica, '2026-12', '2026-12-15', 1);
    const sunday = buildMonthView(replica, '2026-12', '2026-12-15', 0);

    // A Monday-first grid begins on 30 November 2026; a Sunday-first one on the
    // 29th.
    expect(monday.weeks[0]![0]!.date).toBe('2026-11-30');
    expect(sunday.weeks[0]![0]!.date).toBe('2026-11-29');
  });

  it('marks which cells belong to the month and which are padding', () => {
    const replica = replicaWith(() => []);
    const view = buildMonthView(replica, '2026-12', '2026-12-15', WEEK_START_MONDAY);
    const cells = view.weeks.flat();

    const inMonth = cells.filter((c) => c.inMonth);
    expect(inMonth).toHaveLength(31);
    expect(inMonth[0]!.date).toBe('2026-12-01');
    expect(inMonth.at(-1)!.date).toBe('2026-12-31');

    // The leading and trailing cells are real dates from the neighbouring months.
    expect(cells[0]!.inMonth).toBe(false);
    expect(cells[0]!.date).toBe('2026-11-30');
    expect(cells.at(-1)!.inMonth).toBe(false);
  });

  it('marks today and the weekends', () => {
    const replica = replicaWith(() => []);
    const view = buildMonthView(replica, '2026-12', '2026-12-15', WEEK_START_MONDAY);
    const cells = view.weeks.flat();

    expect(cells.filter((c) => c.isToday)).toHaveLength(1);
    expect(cells.find((c) => c.isToday)!.date).toBe('2026-12-15');

    // Weekend is a property of the date, not of the column position. Exactly the
    // Saturdays and Sundays in the grid are marked, and nothing else — an earlier
    // implementation used `index >= 5`, which in a 42-day month grid marked 37 of
    // the 42 cells.
    const weekendCells = cells.filter((c) => c.weekend);
    const saturdays = cells.filter((c) => dayOfWeek(c.date) === 6).length;
    const sundays = cells.filter((c) => dayOfWeek(c.date) === 0).length;
    expect(weekendCells).toHaveLength(saturdays + sundays);
    expect(saturdays).toBe(6);
    expect(sundays).toBe(6);
    // A weekday must never be marked.
    for (const c of cells) {
      const dow = dayOfWeek(c.date);
      if (dow !== 0 && dow !== 6) expect(c.weekend).toBe(false);
    }
  });

  it('places a task in its own day cell', () => {
    const replica = replicaWith((b) => [b.createTask({ title: 'Mid month', date: '2026-12-15' })]);
    const view = buildMonthView(replica, '2026-12', '2026-12-01', WEEK_START_MONDAY);
    const cell = view.weeks.flat().find((c) => c.date === '2026-12-15')!;
    expect(cell.rows.map((r) => r.title)).toEqual(['Mid month']);
  });

  it('shows a task on a padding day when it falls there', () => {
    // 30 November appears in the December grid as a leading cell, so a task on
    // that day must still be drawn — a common source of "my task disappeared at
    // the month boundary".
    const replica = replicaWith((b) => [b.createTask({ title: 'End of Nov', date: '2026-11-30' })]);
    const view = buildMonthView(replica, '2026-12', '2026-12-15', WEEK_START_MONDAY);
    const cell = view.weeks.flat().find((c) => c.date === '2026-11-30')!;
    expect(cell.inMonth).toBe(false);
    expect(cell.rows.map((r) => r.title)).toEqual(['End of Nov']);
  });

  it('expands a recurring task across every week it touches', () => {
    const replica = replicaWith((b) => [
      b.createTask({
        title: 'Standup',
        date: '2026-12-01',
        recurrence: { freq: 'weekly', interval: 1, byWeekday: [2], until: null },
      }),
    ]);
    const view = buildMonthView(replica, '2026-12', '2026-12-15', WEEK_START_MONDAY);
    const cells = view.weeks.flat().filter((c) => c.rows.length > 0);

    // The grid spans whole weeks, so a December grid legitimately includes early
    // January in its trailing padding — and a Tuesday there is drawn. Asserting
    // only December dates was wrong; the grid's real extent is what matters.
    expect(cells.map((c) => c.date)).toEqual([
      '2026-12-01', '2026-12-08', '2026-12-15', '2026-12-22', '2026-12-29',
      '2027-01-05',
    ]);
    // Every one of them is a Tuesday.
    for (const c of cells) expect(dayOfWeek(c.date)).toBe(2);
    // And the December occurrences all belong to the month; the January one does
    // not, which is what the `inMonth` flag is for.
    expect(cells.filter((c) => c.inMonth)).toHaveLength(5);
  });

  it('handles February in a leap year without spilling', () => {
    const replica = replicaWith(() => []);
    const view = buildMonthView(replica, '2024-02', '2024-02-15', WEEK_START_MONDAY);
    const inMonth = view.weeks.flat().filter((c) => c.inMonth);
    expect(inMonth).toHaveLength(29);
    expect(inMonth.at(-1)!.date).toBe('2024-02-29');
  });
});

describe('month navigation helpers', () => {
  it('shifts across year boundaries', () => {
    expect(shiftMonth('2026-12', 1)).toBe('2027-01');
    expect(shiftMonth('2026-01', -1)).toBe('2025-12');
    expect(shiftMonth('2026-06', 6)).toBe('2026-12');
  });

  it('reports the first and last day of a month', () => {
    expect(monthBounds('2026-12')).toEqual({ start: '2026-12-01', end: '2026-12-31' });
    expect(monthBounds('2024-02')).toEqual({ start: '2024-02-01', end: '2024-02-29' });
    expect(monthBounds('2026-02')).toEqual({ start: '2026-02-01', end: '2026-02-28' });
  });

  it('labels a month key', () => {
    expect(monthLabelFromKey('2026-12')).toBe('December 2026');
    expect(monthLabelFromKey('2027-01')).toBe('January 2027');
  });
});

describe('year view', () => {
  it('always reports twelve months with short labels', () => {
    const view = buildYearView(replicaWith(() => []), 2026);
    expect(view.months).toHaveLength(12);
    expect(view.months.map((m) => m.label)).toEqual([
      'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
      'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
    ]);
    expect(view.year).toBe(2026);
    expect(view.total).toBe(0);
  });

  it('counts a task in the right month and nowhere else', () => {
    const replica = replicaWith((b) => [
      b.createTask({ title: 'In December', date: '2026-12-25' }),
      b.createTask({ title: 'In January', date: '2026-01-03' }),
    ]);
    const view = buildYearView(replica, 2026);

    const december = view.months.find((m) => m.month === '2026-12')!;
    const january = view.months.find((m) => m.month === '2026-01')!;

    expect(december.counts.get('2026-12-25')).toBe(1);
    expect(december.total).toBe(1);
    expect(january.counts.get('2026-01-03')).toBe(1);
    expect(view.total).toBe(2);
  });

  it('counts every occurrence of a recurring task', () => {
    // A weekly task across 2026 should land 52 or 53 times, not once.
    const replica = replicaWith((b) => [
      b.createTask({
        title: 'Weekly',
        date: '2026-01-06',
        recurrence: { freq: 'weekly', interval: 1, byWeekday: [2], until: null },
      }),
    ]);
    const view = buildYearView(replica, 2026);

    // Every Tuesday in 2026. 2026-01-01 is a Thursday, so the first Tuesday is
    // the 6th and the year has 52 of them.
    expect(view.total).toBe(52);
    // January 2026 holds four Tuesdays: the 6th, 13th, 20th and 27th.
    expect(view.months.find((m) => m.month === '2026-01')!.total).toBe(4);
    expect(view.months.find((m) => m.month === '2026-12')!.total).toBe(5);
  });

  it('counts several tasks on the same day', () => {
    const replica = replicaWith((b) => [
      b.createTask({ title: 'One', date: '2026-12-25' }),
      b.createTask({ title: 'Two', date: '2026-12-25' }),
      b.createTask({ title: 'Three', date: '2026-12-25' }),
    ]);
    const view = buildYearView(replica, 2026);
    expect(view.months.find((m) => m.month === '2026-12')!.counts.get('2026-12-25')).toBe(3);
  });

  it('ignores undated tasks, which belong to no month', () => {
    const replica = replicaWith((b) => [b.createTask({ title: 'Someday', date: null })]);
    const view = buildYearView(replica, 2026);
    expect(view.total).toBe(0);
  });

  it('ignores deleted tasks', () => {
    const replica = new Replica();
    const b = device();
    const created = b.createTask({ title: 'Gone', date: '2026-12-25' });
    replica.apply(created);
    replica.apply(b.deleteTask(created.entityId, 1_700_000_000_000));
    expect(buildYearView(replica, 2026).total).toBe(0);
  });

  it('does not count a task from another year', () => {
    const replica = replicaWith((b) => [
      b.createTask({ title: 'Last year', date: '2025-12-25' }),
      b.createTask({ title: 'Next year', date: '2027-01-01' }),
    ]);
    const view = buildYearView(replica, 2026);
    expect(view.total).toBe(0);
  });

  it('counts a task on 31 December and 1 January in their own years', () => {
    const replica = replicaWith((b) => [
      b.createTask({ title: 'New Year Eve', date: '2026-12-31' }),
      b.createTask({ title: 'New Year Day', date: '2027-01-01' }),
    ]);
    expect(buildYearView(replica, 2026).total).toBe(1);
    expect(buildYearView(replica, 2027).total).toBe(1);
  });

  it('handles a leap day', () => {
    const replica = replicaWith((b) => [b.createTask({ title: 'Leap', date: '2024-02-29' })]);
    const view = buildYearView(replica, 2024);
    expect(view.months.find((m) => m.month === '2024-02')!.counts.get('2024-02-29')).toBe(1);
    expect(view.total).toBe(1);
  });
});
