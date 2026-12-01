/**
 * Native notification bridge.
 *
 * The desktop shell schedules reminders; the web build has no such capability.
 * This module is the single place that knows the difference, so no component has
 * to care whether it is running inside Tauri.
 *
 * It derives the reminder set from the replica rather than storing it separately.
 * That is the important design decision: notifications are a *projection* of the
 * task data, so they can never drift out of sync with it. Whenever tasks change,
 * the whole set is recomputed and pushed to the shell, which replaces its queue
 * atomically.
 */

import type { Replica, TaskRecord } from '@minecal/shared';
import { addDays, dayOfWeek, diffDays, resolveSeries, todayString } from '@minecal/shared';

/** Shape the Rust scheduler expects. Keys are snake_case to match serde. */
export interface Reminder {
  id: string;
  title: string;
  body?: string;
  /** Unix milliseconds for the reminder instant, in local wall time. */
  at: number;
  task_id: string;
  occurrence_date?: string;
}

/** How long before a task's time the reminder fires. */
export const LEAD_MINUTES = 10;

/** How many days ahead reminders are scheduled. */
const HORIZON_DAYS = 60;

/** True when running inside the Tauri shell rather than a browser. */
export function isDesktop(): boolean {
  return (
    typeof window !== 'undefined' &&
    ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)
  );
}

/** Lazily import the Tauri API so the web build never bundles it. */
async function tauriInvoke<T>(command: string, args?: Record<string, unknown>): Promise<T | null> {
  if (!isDesktop()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return (await invoke(command, args)) as T;
  } catch (err) {
    // A missing command means an older shell; failing silently is better than
    // breaking the app over a non-essential feature.
    console.warn(`notification bridge: ${command} failed`, err);
    return null;
  }
}

/**
 * Turn a local `YYYY-MM-DD` plus `HH:mm` into a Unix millisecond instant.
 *
 * Constructed through the local Date components on purpose: the reminder should
 * fire at 09:30 *on the user's wall clock*, including across a daylight-saving
 * change, which `Date.UTC` would get wrong.
 */
export function instantFor(date: string, time: string): number | null {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const tm = /^(\d{2}):(\d{2})$/.exec(time);
  if (!dm || !tm) return null;
  const local = new Date(
    Number(dm[1]),
    Number(dm[2]) - 1,
    Number(dm[3]),
    Number(tm[1]),
    Number(tm[2]),
    0,
    0,
  );
  return local.getTime();
}

/**
 * Every reminder that should exist right now, derived from the replica.
 *
 * Recurring tasks are expanded across the horizon and their per-occurrence
 * overrides applied, so ticking or moving one occurrence moves its reminder too.
 * Completed occurrences are skipped — nobody wants a notification for something
 * already done.
 */
export function deriveReminders(
  replica: Replica,
  options: { now?: Date; horizonDays?: number; leadMinutes?: number } = {},
): Reminder[] {
  const now = options.now ?? new Date();
  const horizonDays = options.horizonDays ?? HORIZON_DAYS;
  const leadMinutes = options.leadMinutes ?? LEAD_MINUTES;

  const today = todayString(now);
  const horizonEnd = addDays(today, horizonDays);
  const nowMs = now.getTime();
  const out: Reminder[] = [];

  /** Build a reminder for one task on one day, if it qualifies. */
  const consider = (
    task: TaskRecord,
    date: string,
    occurrenceDate: string | null,
    completed: boolean,
  ): void => {
    if (completed) return;
    const time = task.fields.time;
    if (!time) return;

    const at = instantFor(date, time);
    if (at === null) return;

    const fireAt = at - leadMinutes * 60_000;
    // Do not schedule something that has already passed; the shell would either
    // fire a backlog immediately or drop it, and neither is desirable.
    if (fireAt <= nowMs) return;

    const reminder: Reminder = {
      // Stable across recomputations so the shell can match and replace entries.
      id: occurrenceDate ? `${task.id}:${occurrenceDate}` : task.id,
      title: task.fields.title || 'Task',
      at: fireAt,
      task_id: task.id,
    };
    const body = task.fields.notes.trim();
    if (body.length > 0) reminder.body = body.slice(0, 200);
    if (occurrenceDate) reminder.occurrence_date = occurrenceDate;
    out.push(reminder);
  };

  for (const task of replica.tasks.values()) {
    if (task.fields.deletedAt !== null) continue;

    const rule = task.fields.recurrence;
    if (rule && task.fields.date) {
      const occurrences = resolveSeries(
        rule,
        task.fields.date,
        task.fields.completed,
        task.overrides,
        today,
        horizonEnd,
      );
      for (const occ of occurrences) {
        consider(task, occ.displayDate, occ.occurrenceDate, occ.completed);
      }
      continue;
    }

    const date = task.fields.date;
    if (!date) continue;
    if (diffDays(date, today) < 0 || diffDays(date, horizonEnd) > 0) continue;
    consider(task, date, null, task.fields.completed);
  }

  return out.sort((a, b) => a.at - b.at);
}

/**
 * Push the current reminder set to the desktop shell.
 *
 * Safe to call on every data change: the shell replaces its queue wholesale, so
 * this is idempotent and there is no incremental bookkeeping to get wrong.
 */
export async function syncReminders(replica: Replica): Promise<number> {
  if (!isDesktop()) return 0;
  const reminders = deriveReminders(replica);
  const result = await tauriInvoke<number>('schedule_reminders', { reminders });
  return result ?? reminders.length;
}

/** Remove every pending reminder, e.g. when the user signs out. */
export async function cancelAllReminders(): Promise<void> {
  await tauriInvoke('cancel_all_reminders');
}

/** Turn reminders on or off without discarding the derived set. */
export async function setRemindersEnabled(enabled: boolean): Promise<void> {
  await tauriInvoke('set_reminders_enabled', { enabled });
}

/** What the desktop shell reports about its scheduler. */
export interface NotificationStatus {
  enabled: boolean;
  pending: number;
  /** The last delivery failure, or null when healthy. */
  last_error: string | null;
  tick_seconds: number;
  grace_seconds: number;
  local_offset_seconds: number | null;
}

/**
 * Ask the shell how its scheduler is doing.
 *
 * Returns null in a browser, where there is no scheduler to report on. The
 * settings panel uses this to show *why* notifications are not arriving —
 * usually a denied permission — instead of leaving the user with silence.
 */
export async function getNotificationStatus(): Promise<NotificationStatus | null> {
  if (!isDesktop()) return null;
  return tauriInvoke<NotificationStatus>('get_notification_status');
}

/** How many reminders the shell currently has armed, or null in a browser. */
export async function pendingReminderCount(): Promise<number | null> {
  const status = await getNotificationStatus();
  return status ? status.pending : null;
}

/**
 * Ask the OS for notification permission.
 *
 * Returns true when notifications may be shown. On macOS a denial is permanent
 * until the user changes it in System Settings, so the caller should surface that
 * rather than retrying in a loop.
 */
export async function requestNotificationPermission(): Promise<boolean> {
  if (!isDesktop()) {
    if (typeof Notification === 'undefined') return false;
    if (Notification.permission === 'granted') return true;
    if (Notification.permission === 'denied') return false;
    return (await Notification.requestPermission()) === 'granted';
  }
  try {
    const mod = await import('@tauri-apps/plugin-notification');
    let granted = await mod.isPermissionGranted();
    if (!granted) granted = (await mod.requestPermission()) === 'granted';
    return granted;
  } catch (err) {
    console.warn('notification permission request failed', err);
    return false;
  }
}

/** Day-of-week helper re-exported for callers that build preview strings. */
export { dayOfWeek };
