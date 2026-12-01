/**
 * Last-writer-wins resolution.
 *
 * Two rules, both deliberately simple so that behaviour is predictable and
 * reproducible on every client:
 *
 *  1. The higher timestamp wins. Timestamps come from an HLC, so they are
 *     monotonic and causally ordered rather than raw wall-clock readings.
 *  2. If timestamps are *exactly equal*, the lexicographically greater device id
 *     wins. This can only happen when two devices independently produce the same
 *     HLC value, which is rare; the tiebreak exists purely so every replica
 *     reaches the same answer without coordinating.
 *
 * Rule 2 is what makes the merge a deterministic total order — essential,
 * because the server and the clients all run this same function and must agree.
 */

import type { TaskFieldName, TaskFields, TaskRecord, SubtaskFields, SubtaskRecord } from './types.ts';

/** True when `incoming` should replace `current` for this field. */
export function wins(
  incomingTs: number,
  incomingDevice: string,
  currentTs: number | undefined,
  currentDevice: string | undefined,
): boolean {
  if (currentTs === undefined) return true;
  if (incomingTs > currentTs) return true;
  if (incomingTs < currentTs) return false;
  // Identical timestamps: fall back to a stable, replica-independent tiebreak.
  return incomingDevice > (currentDevice ?? '');
}

/** An empty task with no fields set, used as the merge seed. */
export function emptyTask(id: string, now: number): TaskRecord {
  return {
    id,
    fields: {
      title: '',
      notes: '',
      completed: false,
      date: null,
      time: null,
      color: null,
      recurrence: null,
      sortOrder: 0,
      deletedAt: null,
    },
    clocks: {},
    devices: {},
    overrides: {},
    overrideClocks: {},
    overrideDevices: {},
    createdAt: now,
  };
}

/**
 * Apply one field write to a task, mutating it in place.
 * Returns true when the write was accepted (and the record actually changed).
 */
export function applyTaskField<K extends TaskFieldName>(
  task: TaskRecord,
  field: K,
  value: TaskFields[K],
  ts: number,
  device: string,
): boolean {
  if (!wins(ts, device, task.clocks[field], task.devices[field])) return false;
  task.fields[field] = value;
  task.clocks[field] = ts;
  task.devices[field] = device;
  return true;
}

export function emptySubtask(id: string, parentId: string, now: number): SubtaskRecord {
  return {
    id,
    fields: {
      parentId,
      title: '',
      completed: false,
      sortOrder: 0,
      starred: false,
      indent: 0,
      deletedAt: null,
    },
    clocks: {},
    devices: {},
    createdAt: now,
  };
}

export function applySubtaskField<K extends keyof SubtaskFields>(
  sub: SubtaskRecord,
  field: K,
  value: SubtaskFields[K],
  ts: number,
  device: string,
): boolean {
  if (!wins(ts, device, sub.clocks[field], sub.devices[field])) return false;
  sub.fields[field] = value;
  sub.clocks[field] = ts;
  sub.devices[field] = device;
  return true;
}

/** Lowest timestamp that ever needs to be considered for a task. */
export function maxClock(task: TaskRecord | SubtaskRecord): number {
  let max = 0;
  for (const v of Object.values(task.clocks)) {
    if (typeof v === 'number' && v > max) max = v;
  }
  return max;
}

/** True when every field of the task was deleted (used to reap tombstones). */
export function isDeleted(task: TaskRecord): boolean {
  return task.fields.deletedAt !== null;
}
