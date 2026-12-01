/**
 * Reminder derivation tests.
 *
 * Notifications are a projection of task data, so the failure mode to guard
 * against is a reminder that fires at the wrong moment — or one that fires for a
 * task the user already completed. These cover the time arithmetic (including
 * the local-wall-clock requirement), the lead time, recurring occurrences, and
 * the deliberate refusal to schedule anything already in the past.
 */

import { describe, expect, it } from 'vitest';

import { Hlc, OpBuilder, Replica, type Op } from '@minecal/shared';

import { deriveReminders, instantFor, LEAD_MINUTES } from './notifications.ts';

/** Build a replica plus the ops a builder produced, then apply them. */
function setup(build: (ops: OpBuilder) => (Op | null)[]): Replica {
  const replica = new Replica();
  const builder = new OpBuilder('test-device', new Hlc(1_000_000 * 1024));
  const ops = build(builder).filter((op): op is Op => op !== null);
  replica.applyAll(ops);
  return replica;
}

/** A fixed "now": 30 November 2026 at 08:00 local time. */
function fixedNow(): Date {
  return new Date(2026, 10, 30, 8, 0, 0, 0);
}

describe('endpoint defaulting', () => {
  it('falls back to the known server in the desktop shell only', async () => {
    // A blank endpoint means "same origin", which is right for the PWA — it is
    // served by the sync server — and useless in the desktop shell, where the
    // origin is `tauri://localhost`. A desktop user who left the address blank
    // could therefore never connect, with nothing on screen explaining why.
    const mod = await import('./sync-client.ts');
    // The module reads `window` and `localStorage`, neither of which exists in
    // Node, so both are supplied here. `isDesktopShell` deliberately checks
    // `window` rather than `globalThis`, because that is what the browser has.
    const store = new Map<string, string>();
    const savedWindow = (globalThis as Record<string, unknown>).window;

    // The module reads the bare `localStorage` global, not `window.localStorage`,
    // so both are provided.
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    const fakeWindow: Record<string, unknown> = { localStorage: fakeStorage };
    (globalThis as Record<string, unknown>).window = fakeWindow;
    (globalThis as Record<string, unknown>).localStorage = fakeStorage;

    try {
      // Browser: same origin, so blank is correct.
      expect(mod.getEndpoint()).toBe('');

      // Desktop: default to the known deployment.
      fakeWindow.__TAURI_INTERNALS__ = {};
      expect(mod.getEndpoint()).toBe(mod.DEFAULT_ENDPOINT);

      // An explicit value always wins on either platform.
      store.set('minecal:endpoint', 'https://example.test');
      expect(mod.getEndpoint()).toBe('https://example.test');
    } finally {
      (globalThis as Record<string, unknown>).window = savedWindow;
      delete (globalThis as Record<string, unknown>).localStorage;
    }
  });
});

describe('instantFor', () => {
  it('builds a local-time instant, not a UTC one', () => {
    const ms = instantFor('2026-11-30', '09:30');
    expect(ms).not.toBeNull();
    const d = new Date(ms!);
    // The wall-clock fields must match exactly, which is what makes a 09:30
    // reminder fire at 09:30 for the user regardless of their offset.
    expect(d.getFullYear()).toBe(2026);
    expect(d.getMonth()).toBe(10);
    expect(d.getDate()).toBe(30);
    expect(d.getHours()).toBe(9);
    expect(d.getMinutes()).toBe(30);
    expect(d.getSeconds()).toBe(0);
  });

  it('rejects malformed input', () => {
    expect(instantFor('2026-11-30', '9:30')).toBeNull();
    expect(instantFor('30-11-2026', '09:30')).toBeNull();
    expect(instantFor('', '')).toBeNull();
  });
});

describe('deriveReminders', () => {
  it('schedules a reminder before a timed task, and none for an untimed one', () => {
    const replica = setup((ops) => {
      const timed = ops.createTask({ title: 'Standup', date: '2026-11-30', time: '09:30' });
      const untimed = ops.createTask({ title: 'Someday thing', date: '2026-11-30' });
      expect(untimed.entityId).not.toBe(timed.entityId);
      return [timed, untimed];
    });

    const reminders = deriveReminders(replica, { now: fixedNow() });
    expect(reminders).toHaveLength(1);
    expect(reminders[0]!.title).toBe('Standup');

    // The reminder must be LEAD_MINUTES before the task's time.
    const expected = instantFor('2026-11-30', '09:30')! - LEAD_MINUTES * 60_000;
    expect(reminders[0]!.at).toBe(expected);
  });

  it('skips tasks that are already completed', () => {
    const replica = setup((ops) => {
      const t = ops.createTask({ title: 'Done already', date: '2026-11-30', time: '09:30' });
      return [t, ops.setCompleted(t.entityId, true)];
    });

    expect(deriveReminders(replica, { now: fixedNow() })).toHaveLength(0);
  });

  it('does not schedule a reminder whose lead time has already passed', () => {
    const replica = setup((ops) => [
      // 08:05, so a 10-minute lead would fall at 07:55 — before "now".
      ops.createTask({ title: 'Too soon', date: '2026-11-30', time: '08:05' }),
    ]);

    expect(deriveReminders(replica, { now: fixedNow() })).toHaveLength(0);
  });

  it('includes a task later today whose lead time is still ahead', () => {
    const replica = setup((ops) => [
      // 08:30 with a 10-minute lead fires at 08:20, which is after 08:00.
      ops.createTask({ title: 'Soon', date: '2026-11-30', time: '08:30' }),
    ]);

    const reminders = deriveReminders(replica, { now: fixedNow() });
    expect(reminders).toHaveLength(1);
    expect(reminders[0]!.title).toBe('Soon');
  });

  it('ignores past dates and anything beyond the horizon', () => {
    const replica = setup((ops) => [
      ops.createTask({ title: 'Yesterday', date: '2026-11-29', time: '09:30' }),
      ops.createTask({ title: 'Tomorrow', date: '2026-12-01', time: '09:30' }),
      ops.createTask({ title: 'Far future', date: '2027-06-01', time: '09:30' }),
    ]);

    const reminders = deriveReminders(replica, { now: fixedNow() });
    expect(reminders.map((r) => r.title)).toEqual(['Tomorrow']);
  });

  it('attaches notes to the reminder body, truncated', () => {
    const longNote = 'x'.repeat(400);
    const replica = setup((ops) => [
      ops.createTask({ title: 'With notes', date: '2026-11-30', time: '09:30', notes: longNote }),
    ]);

    const reminder = deriveReminders(replica, { now: fixedNow() })[0]!;
    expect(reminder.body).toBeDefined();
    expect(reminder.body!.length).toBeLessThanOrEqual(200);
  });

  it('expands a repeating task across the horizon', () => {
    const replica = setup((ops) => [
      ops.createTask({
        title: 'Daily standup',
        date: '2026-12-01',
        time: '09:30',
        recurrence: { freq: 'daily', interval: 1, until: null },
      }),
    ]);

    const reminders = deriveReminders(replica, { now: fixedNow(), horizonDays: 3 });
    // 1, 2 and 3 December: three occurrences inside the window.
    expect(reminders).toHaveLength(3);
    expect(reminders.map((r) => r.occurrence_date)).toEqual([
      '2026-12-01', '2026-12-02', '2026-12-03',
    ]);
  });

  it('drops the reminder for an occurrence that has been ticked', () => {
    const replica = setup((ops) => {
      const t = ops.createTask({
        title: 'Daily',
        date: '2026-12-01',
        time: '09:30',
        recurrence: { freq: 'daily', interval: 1, until: null },
      });
      return [t, ops.completeOccurrence(t.entityId, '2026-12-02', true)];
    });

    const reminders = deriveReminders(replica, { now: fixedNow(), horizonDays: 3 });
    expect(reminders.map((r) => r.occurrence_date)).toEqual(['2026-12-01', '2026-12-03']);
  });

  it('follows an occurrence that was dragged to another day', () => {
    const replica = setup((ops) => {
      const t = ops.createTask({
        title: 'Weekly review',
        date: '2026-11-30',
        time: '17:00',
        recurrence: { freq: 'weekly', interval: 1, byWeekday: [1], until: null },
      });
      return [t, ops.moveOccurrence(t.entityId, '2026-11-30', '2026-12-01')];
    });

    const reminders = deriveReminders(replica, { now: fixedNow() });
    const moved = reminders.find((r) => r.occurrence_date === '2026-11-30');
    expect(moved).toBeDefined();
    // The reminder must follow the task to the day it was dragged to.
    expect(moved!.at).toBe(instantFor('2026-12-01', '17:00')! - LEAD_MINUTES * 60_000);
  });

  it('omits a skipped occurrence', () => {
    const replica = setup((ops) => {
      const t = ops.createTask({
        title: 'Daily',
        date: '2026-12-01',
        time: '09:30',
        recurrence: { freq: 'daily', interval: 1, until: null },
      });
      return [t, ops.skipOccurrence(t.entityId, '2026-12-01')];
    });

    const reminders = deriveReminders(replica, { now: fixedNow(), horizonDays: 2 });
    expect(reminders.map((r) => r.occurrence_date)).toEqual(['2026-12-02']);
  });

  it('omits deleted tasks', () => {
    const replica = setup((ops) => {
      const t = ops.createTask({ title: 'Deleted', date: '2026-11-30', time: '09:30' });
      return [t, ops.deleteTask(t.entityId, 1_700_000_000_000)];
    });

    expect(deriveReminders(replica, { now: fixedNow() })).toHaveLength(0);
  });

  it('returns reminders sorted by when they fire', () => {
    const replica = setup((ops) => [
      ops.createTask({ title: 'Late', date: '2026-11-30', time: '18:00' }),
      ops.createTask({ title: 'Early', date: '2026-11-30', time: '09:30' }),
      ops.createTask({ title: 'Midday', date: '2026-11-30', time: '12:00' }),
    ]);

    const reminders = deriveReminders(replica, { now: fixedNow() });
    expect(reminders.map((r) => r.title)).toEqual(['Early', 'Midday', 'Late']);
    for (let i = 1; i < reminders.length; i++) {
      expect(reminders[i]!.at).toBeGreaterThanOrEqual(reminders[i - 1]!.at);
    }
  });

  it('gives each occurrence a distinct, stable id', () => {
    const replica = setup((ops) => [
      ops.createTask({
        title: 'Daily',
        date: '2026-12-01',
        time: '09:30',
        recurrence: { freq: 'daily', interval: 1, until: null },
      }),
    ]);

    const first = deriveReminders(replica, { now: fixedNow(), horizonDays: 3 });
    const second = deriveReminders(replica, { now: fixedNow(), horizonDays: 3 });

    expect(new Set(first.map((r) => r.id)).size).toBe(first.length);
    // Recomputing must yield identical ids, so the shell can replace its queue
    // without re-firing anything.
    expect(second.map((r) => r.id)).toEqual(first.map((r) => r.id));
  });
});
