/**
 * Sync-core tests.
 *
 * These cover the cases that actually break real sync systems: concurrent edits
 * to different fields, concurrent edits to the same field, clock skew, delete
 * versus edit races, and idempotent replay. If these pass, the merge is
 * deterministic and every replica converges.
 */

import { describe, expect, it } from 'vitest';

import { Hlc, pack, unpack } from './hlc.ts';
import { wins } from './lww.ts';
import { Replica } from './replica.ts';
import { OpBuilder } from './mutations.ts';
import type { Op } from './types.ts';
import { addDays, addMonths, addYears, daysInMonth, diffDays, isDateString, startOfWeek, todayString, weekDays } from './date.ts';
import { idTimestamp, newId } from './ids.ts';
import { occurrencesUpTo, resolveSeries } from './recurrence.ts';
import { extractSmartTime } from './smart-date.ts';
import { orderForIndex } from './ordering.ts';

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** A device with its own clock and op builder, representing one client. */
function device(deviceId: string, startWall = 1_000_000) {
  const clock = new Hlc(pack({ wall: startWall, counter: 0 }));
  return new OpBuilder(deviceId, clock);
}

/** Build a replica preloaded with a created task, returning its id. */
function withTask(dev: OpBuilder, replica: Replica, fields: Record<string, unknown> = {}) {
  const create = dev.createTask({ title: 'Original', date: '2026-11-30', ...fields });
  replica.apply(create);
  return create.entityId;
}

// ---------------------------------------------------------------------------
// HLC
// ---------------------------------------------------------------------------

describe('hybrid logical clock', () => {
  it('packs and unpacks without loss', () => {
    const wall = 1_700_000_000_000;
    const counter = 7;
    const state = unpack(pack({ wall, counter }));
    expect(state.wall).toBe(wall);
    expect(state.counter).toBe(counter);
  });

  it('stays strictly increasing across rapid writes in the same millisecond', () => {
    const hlc = new Hlc();
    const seen: number[] = [];
    for (let i = 0; i < 500; i++) seen.push(hlc.next(1_700_000_000_000));
    for (let i = 1; i < seen.length; i++) {
      expect(seen[i]!).toBeGreaterThan(seen[i - 1]!);
    }
  });

  it('never goes backwards when the wall clock is behind', () => {
    const hlc = new Hlc();
    const first = hlc.next(2_000_000_000_000);
    // Clock jumps backwards by an hour (NTP correction, laptop wake, etc.).
    const second = hlc.next(2_000_000_000_000 - 3_600_000);
    expect(second).toBeGreaterThan(first);
  });

  it('sorts after a remote write it has observed', () => {
    const a = new Hlc();
    const b = new Hlc();
    const writeB = b.next(1_700_000_000_000);

    a.observe(writeB, 1_700_000_000_000);
    const writeA = a.next(1_700_000_000_000);

    expect(writeA).toBeGreaterThan(writeB);
  });

  it('is causally consistent across a chain of three devices', () => {
    const a = new Hlc();
    const b = new Hlc();
    const c = new Hlc();
    const t = 1_700_000_000_000;

    const wa = a.next(t);
    b.observe(wa, t);
    const wb = b.next(t);
    c.observe(wb, t);
    const wc = c.next(t);

    expect(wa).toBeLessThan(wb);
    expect(wb).toBeLessThan(wc);
  });
});

// ---------------------------------------------------------------------------
// LWW ordering
// ---------------------------------------------------------------------------

describe('last-writer-wins ordering', () => {
  it('accepts the first write to a field', () => {
    expect(wins(10, 'a', undefined, undefined)).toBe(true);
  });

  it('prefers the higher timestamp', () => {
    expect(wins(20, 'a', 10, 'z')).toBe(true);
    expect(wins(5, 'z', 10, 'a')).toBe(false);
  });

  it('breaks ties by device id so every replica agrees', () => {
    expect(wins(10, 'b', 10, 'a')).toBe(true);
    expect(wins(10, 'a', 10, 'b')).toBe(false);
    // Identical device and timestamp is not a win; replay must be a no-op.
    expect(wins(10, 'a', 10, 'a')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Convergence
// ---------------------------------------------------------------------------

describe('replica convergence', () => {
  it('merges concurrent edits to different fields without losing either', () => {
    const alice = device('alice');
    const bob = device('bob');
    const aliceReplica = new Replica();
    const bobReplica = new Replica();

    const taskId = withTask(alice, aliceReplica);
    bobReplica.applyAll(aliceReplica.log);

    // Alice retitles, Bob recolours — independently, from the same base.
    const retitle = alice.updateTask(taskId, { title: 'From Alice' })!;
    const recolor = bob.updateTask(taskId, { color: 'pink' })!;

    aliceReplica.apply(retitle);
    aliceReplica.apply(recolor);
    bobReplica.apply(recolor);
    bobReplica.apply(retitle);

    const a = aliceReplica.tasks.get(taskId)!;
    const b = bobReplica.tasks.get(taskId)!;

    expect(a.fields.title).toBe('From Alice');
    expect(a.fields.color).toBe('pink');
    // Both replicas must agree exactly.
    expect(b.fields.title).toBe(a.fields.title);
    expect(b.fields.color).toBe(a.fields.color);
  });

  it('resolves concurrent edits to the same field identically on both replicas', () => {
    const alice = device('alice', 1_000_000);
    const bob = device('bob', 1_000_000);
    const aliceReplica = new Replica();
    const bobReplica = new Replica();

    const taskId = withTask(alice, aliceReplica);
    bobReplica.applyAll(aliceReplica.log);

    // Same wall clock, different devices: the HLC and tiebreak must decide.
    const fromAlice = alice.updateTask(taskId, { title: 'Alice wins?' })!;
    const fromBob = bob.updateTask(taskId, { title: 'Bob wins?' })!;

    // Both replicas must see both ops, in their own local order.
    aliceReplica.apply(fromAlice);
    aliceReplica.apply(fromBob);
    bobReplica.apply(fromBob);
    bobReplica.apply(fromAlice);

    expect(aliceReplica.tasks.get(taskId)!.fields.title).toBe(
      bobReplica.tasks.get(taskId)!.fields.title,
    );
  });

  it('is order-independent: applying ops in any order yields the same state', () => {
    const alice = device('alice', 5_000_000);
    const bob = device('bob', 5_000_000);
    const seed = new Replica();
    const taskId = withTask(alice, seed);

    const ops: Op[] = [
      alice.updateTask(taskId, { title: 'A' })!,
      bob.updateTask(taskId, { color: 'mango' })!,
      alice.updateTask(taskId, { date: '2026-12-25' })!,
      bob.updateTask(taskId, { title: 'B' })!,
      alice.updateTask(taskId, { completed: true })!,
    ];

    const forward = new Replica();
    forward.applyAll([...seed.log, ...ops]);

    const backward = new Replica();
    const shuffled = [...seed.log, ...[...ops].reverse()];
    backward.applyAll(shuffled);

    expect(backward.tasks.get(taskId)!.fields).toEqual(forward.tasks.get(taskId)!.fields);
  });

  it('ignores duplicate ops, making retries idempotent', () => {
    const dev = device('dev-1');
    const replica = new Replica();
    const op = dev.createTask({ title: 'Once' });

    const first = replica.apply(op);
    const second = replica.apply(op);

    expect(first.applied).toBe(true);
    expect(second.applied).toBe(false);
    expect(second.reason).toBe('duplicate');
    expect(replica.liveTasks()).toHaveLength(1);
  });

  it('resolves a delete/edit race without resurrecting data', () => {
    const alice = device('alice', 9_000_000);
    const bob = device('bob', 9_000_000);
    const replica = new Replica();

    const taskId = withTask(alice, replica);

    // Alice deletes at ts T, Bob edits at ts T+1 (later, so the edit wins the
    // title field, but the deletion stands for the deletedAt field).
    const del = alice.deleteTask(taskId, 500);
    const edit = bob.updateTask(taskId, { notes: 'edited after delete' })!;

    replica.apply(del);
    replica.apply(edit);

    const task = replica.tasks.get(taskId)!;
    expect(task.fields.deletedAt).toBe(500);
    expect(task.fields.notes).toBe('edited after delete');
    // Soft-deleted tasks must not appear in the live working set.
    expect(replica.liveTasks()).toHaveLength(0);
  });

  it('survives clock skew: a device with a fast clock wins, a slow one loses', () => {
    const fast = device('fast', 999_999_999_999);
    const slow = device('slow', 1_000);
    const replica = new Replica();
    const taskId = withTask(fast, replica);

    const fastOp = fast.updateTask(taskId, { title: 'fast' })!;
    const slowOp = slow.updateTask(taskId, { title: 'slow' })!;

    replica.apply(slowOp);
    replica.apply(fastOp);

    expect(replica.tasks.get(taskId)!.fields.title).toBe('fast');
  });

  it('rejects malformed ops instead of throwing', () => {
    const replica = new Replica();

    expect(replica.apply({ opId: newId(), deviceId: '', entity: 'task', entityId: 'x', ts: 1, fields: {} }).applied).toBe(false);
    expect(replica.apply({ opId: newId(), deviceId: 'd', entity: 'task', entityId: 'x', ts: Number.NaN, fields: {} }).applied).toBe(false);
    // Structurally fine, but carries no valid fields, so nothing changes.
    expect(replica.apply({ opId: newId(), deviceId: 'd', entity: 'task', entityId: 'x', ts: 1, fields: { title: 42 } }).applied).toBe(false);
  });

  it('validates field values and keeps the previous value when they are bad', () => {
    const dev = device('dev-1');
    const replica = new Replica();
    const taskId = withTask(dev, replica, { title: 'Keep me' });

    // Valid title, invalid date/colour/time: only the valid field may land.
    const op = dev.updateTask(taskId, {
      title: 'changed',
      date: 'not-a-date',
      color: 'chartreuse',
      time: '99:99',
    })!;
    replica.apply(op);

    const task = replica.tasks.get(taskId)!;
    expect(task.fields.title).toBe('changed');
    expect(task.fields.date).toBe('2026-11-30'); // unchanged
    expect(task.fields.color).toBeNull();
    expect(task.fields.time).toBeNull();
  });

  it('normalises a valid time and rejects an out-of-range one', () => {
    const dev = device('dev-1');
    const replica = new Replica();
    const taskId = withTask(dev, replica);

    replica.apply(dev.updateTask(taskId, { time: '9:05' })!);
    // "9:05" is padded to a canonical HH:mm form.
    expect(replica.tasks.get(taskId)!.fields.time).toBe('09:05');

    replica.apply(dev.updateTask(taskId, { time: '24:00' })!);
    expect(replica.tasks.get(taskId)!.fields.time).toBe('09:05');
  });
});

// ---------------------------------------------------------------------------
// Occurrence overrides
// ---------------------------------------------------------------------------

describe('recurring task overrides', () => {
  it('ticks one occurrence without affecting the rest of the series', () => {
    const dev = device('dev-1');
    const replica = new Replica();
    const taskId = withTask(dev, replica, {
      title: 'Standup',
      recurrence: { freq: 'daily', interval: 1, until: null },
    });

    replica.apply(dev.completeOccurrence(taskId, '2026-12-02', true));

    const task = replica.tasks.get(taskId)!;
    const resolved = resolveSeries(
      task.fields.recurrence!, '2026-11-30', task.fields.completed,
      task.overrides, '2026-11-30', '2026-12-04',
    );

    const dec2 = resolved.find((r) => r.occurrenceDate === '2026-12-02')!;
    const dec3 = resolved.find((r) => r.occurrenceDate === '2026-12-03')!;
    expect(dec2.completed).toBe(true);
    expect(dec3.completed).toBe(false);
  });

  it('moves one occurrence to another day, mirroring Tweek drag semantics', () => {
    const dev = device('dev-1');
    const replica = new Replica();
    const taskId = withTask(dev, replica, {
      title: 'Weekly review',
      recurrence: { freq: 'weekly', interval: 1, byWeekday: [1], until: null },
    });

    // 2026-11-30 is a Monday; drag that occurrence to Wednesday.
    replica.apply(dev.moveOccurrence(taskId, '2026-11-30', '2026-12-02'));

    const task = replica.tasks.get(taskId)!;
    const resolved = resolveSeries(
      task.fields.recurrence!, '2026-11-30', false, task.overrides,
      '2026-11-30', '2026-12-06',
    );

    const moved = resolved.find((r) => r.occurrenceDate === '2026-11-30')!;
    expect(moved.displayDate).toBe('2026-12-02');
    expect(moved.moved).toBe(true);
    // It must not also appear on its original day.
    expect(resolved.filter((r) => r.displayDate === '2026-11-30')).toHaveLength(0);
  });

  it('skips a single occurrence', () => {
    const dev = device('dev-1');
    const replica = new Replica();
    const taskId = withTask(dev, replica, {
      title: 'Daily',
      recurrence: { freq: 'daily', interval: 1, until: null },
    });

    replica.apply(dev.skipOccurrence(taskId, '2026-12-01'));

    const task = replica.tasks.get(taskId)!;
    const resolved = resolveSeries(
      task.fields.recurrence!, '2026-11-30', false, task.overrides,
      '2026-11-30', '2026-12-03',
    );
    expect(resolved.map((r) => r.occurrenceDate)).toEqual(['2026-11-30', '2026-12-02', '2026-12-03']);
  });

  it('resolves concurrent overrides deterministically', () => {
    const alice = device('alice', 7_000_000);
    const bob = device('bob', 7_000_000);
    const aliceReplica = new Replica();
    const bobReplica = new Replica();

    const taskId = withTask(alice, aliceReplica, {
      recurrence: { freq: 'daily', interval: 1, until: null },
    });
    bobReplica.applyAll(aliceReplica.log);

    const a = alice.completeOccurrence(taskId, '2026-12-01', true);
    const b = bob.completeOccurrence(taskId, '2026-12-01', false);

    // Each replica integrates both ops, in opposite local order.
    aliceReplica.apply(a);
    aliceReplica.apply(b);
    bobReplica.apply(b);
    bobReplica.apply(a);

    const fromAlice = aliceReplica.tasks.get(taskId)!.overrides['2026-12-01'];
    const fromBob = bobReplica.tasks.get(taskId)!.overrides['2026-12-01'];
    expect(fromAlice).toEqual(fromBob);
    // Exactly one of the two writes must survive — never a merge of both.
    expect([{ completed: true }, { completed: false }]).toContainEqual(fromAlice);
  });
});

// ---------------------------------------------------------------------------
// Subtasks and settings
// ---------------------------------------------------------------------------

describe('subtasks and settings', () => {
  it('orders subtasks by sortOrder and merges concurrent additions', () => {
    const alice = device('alice', 3_000_000);
    const bob = device('bob', 3_000_000);
    const replica = new Replica();
    const taskId = withTask(alice, replica);

    const s1 = alice.appendSubtask(taskId, []);
    replica.apply(s1);
    const s2 = bob.appendSubtask(taskId, replica.subtasksOf(taskId));
    replica.apply(s2);

    const list = replica.subtasksOf(taskId);
    expect(list).toHaveLength(2);
    expect(list[0]!.fields.sortOrder).toBeLessThan(list[1]!.fields.sortOrder);
  });

  it('drops deleted subtasks from the live set', () => {
    const dev = device('dev-1');
    const replica = new Replica();
    const taskId = withTask(dev, replica);
    const sub = dev.appendSubtask(taskId, []);
    replica.apply(sub);

    expect(replica.subtasksOf(taskId)).toHaveLength(1);
    replica.apply(dev.deleteSubtask(sub.entityId, 1_000));
    expect(replica.subtasksOf(taskId)).toHaveLength(0);
  });

  it('syncs settings and rejects out-of-range values', () => {
    const dev = device('dev-1');
    const replica = new Replica();

    replica.apply(dev.updateSettings({ weekStartsOn: 0, colorMode: 'dark' })!);
    expect(replica.settings.weekStartsOn).toBe(0);
    expect(replica.settings.colorMode).toBe('dark');

    // A malformed accent must not corrupt the stored theme.
    replica.apply(dev.updateSettings({ accent: 'not-a-colour' })!);
    expect(replica.settings.accent).toBe('#5167F4');
  });

  it('reports the maximum observed timestamp for seeding a new client', () => {
    const dev = device('dev-1', 1_234_567);
    const replica = new Replica();
    withTask(dev, replica);
    expect(replica.maxTimestamp()).toBeGreaterThan(pack({ wall: 1_234_567, counter: 0 }));
  });
});

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

describe('calendar-day arithmetic', () => {
  it('validates date strings, rejecting impossible days', () => {
    expect(isDateString('2026-11-30')).toBe(true);
    expect(isDateString('2024-02-29')).toBe(true); // leap year
    expect(isDateString('2026-02-29')).toBe(false); // not a leap year
    expect(isDateString('2026-13-01')).toBe(false);
    expect(isDateString('2026-00-10')).toBe(false);
    expect(isDateString('2026-11-31')).toBe(false);
    expect(isDateString('26-11-30')).toBe(false);
    expect(isDateString(null)).toBe(false);
  });

  it('adds days across month, year and leap boundaries', () => {
    expect(addDays('2026-11-30', 1)).toBe('2026-12-01');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2024-02-28', 1)).toBe('2024-02-29');
    expect(addDays('2026-02-28', 1)).toBe('2026-03-01');
    expect(addDays('2027-01-01', -1)).toBe('2026-12-31');
  });

  it('does not shift the day across a DST transition', () => {
    // In Asia/Shanghai there is no DST, but this guards the UTC-anchored
    // implementation against regressions if the anchor is ever changed.
    let day = '2026-03-01';
    for (let i = 0; i < 400; i++) day = addDays(day, 1);
    expect(diffDays(day, '2026-03-01')).toBe(400);
  });

  it('clamps month and year arithmetic to valid days', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2024-01-31', 1)).toBe('2024-02-29');
    expect(addYears('2024-02-29', 1)).toBe('2025-02-28');
    expect(daysInMonth('2024-02-01')).toBe(29);
    expect(daysInMonth('2026-02-01')).toBe(28);
  });

  it('computes week boundaries for both week starts', () => {
    // 2026-11-30 is a Monday.
    expect(startOfWeek('2026-11-30', 1)).toBe('2026-11-30');
    expect(startOfWeek('2026-11-30', 0)).toBe('2026-11-29');
    expect(weekDays('2026-12-02', 1)).toEqual([
      '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03',
      '2026-12-04', '2026-12-05', '2026-12-06',
    ]);
  });

  it('produces a local day string that matches the local calendar', () => {
    const now = new Date(2026, 10, 30, 23, 30); // 30 Nov 2026, 23:30 local
    expect(todayString(now)).toBe('2026-11-30');
  });
});

// ---------------------------------------------------------------------------
// Recurrence
// ---------------------------------------------------------------------------

describe('recurrence expansion', () => {
  it('expands daily rules', () => {
    const days = occurrencesUpTo({ freq: 'daily', interval: 1, until: null }, '2026-11-30', '2026-12-02');
    expect(days).toEqual(['2026-11-30', '2026-12-01', '2026-12-02']);
  });

  it('honours an interval greater than one', () => {
    const days = occurrencesUpTo({ freq: 'daily', interval: 3, until: null }, '2026-11-30', '2026-12-09');
    expect(days).toEqual(['2026-11-30', '2026-12-03', '2026-12-06', '2026-12-09']);
  });

  it('expands weekdays only, skipping the weekend', () => {
    const days = occurrencesUpTo(
      { freq: 'weekly', interval: 1, byWeekday: [1, 2, 3, 4, 5], until: null },
      '2026-11-30', '2026-12-06',
    );
    expect(days).toEqual(['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']);
  });

  it('keeps biweekly rules aligned to the series week rather than drifting', () => {
    // Mondays, every other week. The second occurrence must be 14 days later,
    // not 7, and must stay on a Monday.
    const days = occurrencesUpTo(
      { freq: 'weekly', interval: 2, byWeekday: [1], until: null },
      '2026-11-30', '2027-01-15',
    );
    expect(days).toEqual(['2026-11-30', '2026-12-14', '2026-12-28', '2027-01-11']);
  });

  it('clamps monthly rules to the end of short months', () => {
    const days = occurrencesUpTo({ freq: 'monthly', interval: 1, until: null }, '2026-01-31', '2026-04-30');
    expect(days).toEqual(['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30']);
  });

  it('handles yearly rules including a leap day', () => {
    const days = occurrencesUpTo({ freq: 'yearly', interval: 1, until: null }, '2024-02-29', '2026-12-31');
    expect(days).toEqual(['2024-02-29', '2025-02-28', '2026-02-28']);
  });

  it('stops at the until date', () => {
    const days = occurrencesUpTo(
      { freq: 'daily', interval: 1, until: '2026-12-01' },
      '2026-11-30', '2026-12-31',
    );
    expect(days).toEqual(['2026-11-30', '2026-12-01']);
  });

  it('returns nothing when the window ends before the series starts', () => {
    expect(occurrencesUpTo({ freq: 'daily', interval: 1, until: null }, '2026-12-10', '2026-12-01')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Smart time recognition
// ---------------------------------------------------------------------------

describe('smart time recognition', () => {
  it('recognises a time at the start of a title', () => {
    expect(extractSmartTime('9:30 Standup')).toEqual({ time: '09:30', title: 'Standup' });
  });

  it('recognises a time at the end of a title', () => {
    expect(extractSmartTime('Lunch 12:00')).toEqual({ time: '12:00', title: 'Lunch' });
  });

  it('understands am/pm and 24-hour clocks', () => {
    expect(extractSmartTime('Call mom at 5pm')).toEqual({ time: '17:00', title: 'Call mom' });
    expect(extractSmartTime('Dentist at 3:15 pm')).toEqual({ time: '15:15', title: 'Dentist' });
    expect(extractSmartTime('15:45 Review')).toEqual({ time: '15:45', title: 'Review' });
  });

  it('takes the start of an explicit range', () => {
    const hit = extractSmartTime('14:00-15:00 Team sync');
    expect(hit?.time).toBe('14:00');
    expect(hit?.endTime).toBe('15:00');
    expect(hit?.title).toBe('Team sync');
  });

  it('refuses to treat a deadline as a start time', () => {
    expect(extractSmartTime('Submit report by 18:00')).toBeNull();
    expect(extractSmartTime('Run till 6pm')).toBeNull();
  });

  it('ignores bare numbers and durations', () => {
    expect(extractSmartTime('Buy 2 tickets')).toBeNull();
    expect(extractSmartTime('Call 5-10 minutes')).toBeNull();
  });

  it('ignores dates', () => {
    expect(extractSmartTime("Mom's birthday 12.05")).toBeNull();
  });

  it('ignores a time buried in the middle of a title', () => {
    expect(extractSmartTime('Standup 9:30 notes')).toBeNull();
  });

  it('ignores a title that is only a time', () => {
    expect(extractSmartTime('9:30')).toBeNull();
  });

  it('strips a dangling connector from the cleaned title', () => {
    expect(extractSmartTime('Team sync at 14:00')?.title).toBe('Team sync');
  });
});

// ---------------------------------------------------------------------------
// Ordering
// ---------------------------------------------------------------------------

describe('fractional ordering', () => {
  it('places an item between its neighbours', () => {
    const order = orderForIndex([1024, 2048], 1);
    expect(order).toBeGreaterThan(1024);
    expect(order).toBeLessThan(2048);
  });

  it('handles the ends of a list', () => {
    expect(orderForIndex([1024, 2048], 0)).toBeLessThan(1024);
    expect(orderForIndex([1024, 2048], 2)).toBeGreaterThan(2048);
    expect(orderForIndex([], 0)).toBe(1024);
  });

  it('produces exactly one op per reorder', () => {
    const dev = device('dev-1');
    const replica = new Replica();
    const a = withTask(dev, replica, { title: 'A' });
    const bCreate = dev.createTask({ title: 'B', date: '2026-11-30', sortOrder: 2048 });
    replica.apply(bCreate);

    const before = replica.log.length;
    const op = dev.reorderTask(bCreate.entityId, [a], 0, replica);
    replica.apply(op);

    expect(replica.log.length).toBe(before + 1);
    const tasks = replica.liveTasks().sort((x, y) => x.fields.sortOrder - y.fields.sortOrder);
    expect(tasks[0]!.fields.title).toBe('B');
  });
});

// ---------------------------------------------------------------------------
// Ids
// ---------------------------------------------------------------------------

describe('uuidv7 identifiers', () => {
  it('generates unique, correctly-shaped identifiers', () => {
    const ids = new Set<string>();
    for (let i = 0; i < 5_000; i++) ids.add(newId());
    expect(ids.size).toBe(5_000);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('sorts chronologically by creation time', () => {
    const earlier = newId();
    // Busy-wait briefly so the millisecond component differs.
    const until = Date.now() + 3;
    while (Date.now() < until) { /* spin */ }
    const later = newId();
    expect(later > earlier).toBe(true);
  });

  it('exposes the embedded timestamp', () => {
    const before = Date.now();
    const id = newId();
    const ts = idTimestamp(id);
    expect(ts).not.toBeNull();
    expect(Math.abs(ts! - before)).toBeLessThan(1_000);
  });
});
