/**
 * Turning user actions into ops.
 *
 * Every function here is pure: it takes the current state, produces an `Op`, and
 * returns it. Nothing is mutated and nothing is sent. The caller decides when to
 * persist and transmit, which keeps the UI responsive and makes the offline path
 * identical to the online one — an op is queued either way.
 *
 * One user action produces exactly one op even when it touches several fields,
 * so a task and its first subtask, or a title and its colour, stay together.
 */

import { Hlc } from './hlc.ts';
import { newId } from './ids.ts';
import { orderForIndex, orderAfter } from './ordering.ts';
import type { Replica } from './replica.ts';
import type {
  OccurrenceOverride,
  Op,
  Recurrence,
  SubtaskRecord,
  SyncedSettings,
  TaskColor,
  TaskRecord,
} from './types.ts';

/** Builds ops for one device. Owns the clock and the pending queue. */
export class OpBuilder {
  readonly deviceId: string;
  readonly clock: Hlc;

  constructor(deviceId: string, clock: Hlc) {
    this.deviceId = deviceId;
    this.clock = clock;
  }

  /** Start from the highest timestamp already present in a replica. */
  static seeded(deviceId: string, replica: Replica): OpBuilder {
    return new OpBuilder(deviceId, new Hlc(replica.maxTimestamp()));
  }

  private base(entity: Op['entity'], entityId: string, ts: number): Op {
    return { opId: newId(), deviceId: this.deviceId, entity, entityId, ts, fields: {} };
  }

  // -- tasks ---------------------------------------------------------------

  /** Create a task. `date` null places it in Someday. */
  createTask(init: {
    title?: string;
    notes?: string;
    date?: string | null;
    time?: string | null;
    color?: TaskColor | null;
    recurrence?: Recurrence | null;
    sortOrder?: number;
  }): Op {
    const ts = this.clock.next();
    const op = this.base('task', newId(), ts);
    op.fields = {
      title: init.title ?? '',
      notes: init.notes ?? '',
      completed: false,
      date: init.date ?? null,
      time: init.time ?? null,
      color: init.color ?? null,
      recurrence: init.recurrence ?? null,
      sortOrder: init.sortOrder ?? 1024,
      deletedAt: null,
    };
    return op;
  }

  /** Update one or more fields of a task. Empty updates produce no op. */
  updateTask(taskId: string, changes: Partial<Record<string, unknown>>): Op | null {
    const keys = Object.keys(changes);
    if (keys.length === 0) return null;
    const ts = this.clock.next();
    const op = this.base('task', taskId, ts);
    op.fields = { ...changes };
    return op;
  }

  /** Toggle a task's completed flag. */
  setCompleted(taskId: string, completed: boolean): Op {
    return this.updateTask(taskId, { completed }) as Op;
  }

  /** Move a task to a calendar day, or to Someday when `date` is null. */
  moveTask(taskId: string, date: string | null): Op {
    return this.updateTask(taskId, { date }) as Op;
  }

  /** Soft-delete a task. */
  deleteTask(taskId: string, now: number = Date.now()): Op {
    return this.updateTask(taskId, { deletedAt: now }) as Op;
  }

  /** Restore a soft-deleted task. */
  restoreTask(taskId: string): Op {
    return this.updateTask(taskId, { deletedAt: null }) as Op;
  }

  /**
   * Place a task at `index` among `orderedIds` (which must exclude `taskId`).
   * Produces a single op by choosing a sort order between the neighbours.
   */
  reorderTask(taskId: string, orderedIds: string[], index: number, replica: Replica): Op {
    const orders: number[] = [];
    for (const id of orderedIds) {
      const t = replica.tasks.get(id);
      if (t) orders.push(t.fields.sortOrder);
    }
    return this.updateTask(taskId, { sortOrder: orderForIndex(orders, index) }) as Op;
  }

  /** Append `taskId` after the current last task of a day. */
  appendToDay(taskId: string, dayTasks: TaskRecord[]): Op {
    let max: number | undefined;
    for (const t of dayTasks) {
      if (t.id === taskId) continue;
      if (max === undefined || t.fields.sortOrder > max) max = t.fields.sortOrder;
    }
    return this.updateTask(taskId, { sortOrder: orderAfter(max) }) as Op;
  }

  // -- occurrence overrides -------------------------------------------------

  /**
   * Record that one occurrence of a repeating task was ticked, dragged or
   * skipped, without touching the series itself.
   *
   * `mergeWith` carries forward the fields of the existing override. An override
   * is merged as a whole object (see `Replica.apply`), so writing
   * `{ movedTo }` alone would silently drop a `completed` flag set earlier —
   * dragging a task you had already ticked would un-tick it. Callers therefore
   * pass what is already there, and this composes the new state on top.
   */
  setOccurrence(
    taskId: string,
    occurrenceDate: string,
    value: { completed?: boolean; movedTo?: string; skipped?: boolean },
    mergeWith?: OccurrenceOverride,
  ): Op {
    const ts = this.clock.next();
    const op = this.base('override', taskId, ts);
    // Start from what is already recorded, then apply the change. `undefined`
    // values must not overwrite an existing field, so they are filtered out
    // rather than assigned.
    const merged: OccurrenceOverride = { ...(mergeWith ?? {}) };
    for (const [key, v] of Object.entries(value)) {
      if (v === undefined) continue;
      (merged as Record<string, unknown>)[key] = v;
    }
    op.fields = { date: occurrenceDate, value: merged };
    return op;
  }

  /** Tick one occurrence of a repeating task. */
  completeOccurrence(
    taskId: string,
    occurrenceDate: string,
    completed: boolean,
    mergeWith?: OccurrenceOverride,
  ): Op {
    return this.setOccurrence(taskId, occurrenceDate, { completed }, mergeWith);
  }

  /** Drag one occurrence of a repeating task to another day. */
  moveOccurrence(
    taskId: string,
    occurrenceDate: string,
    to: string,
    mergeWith?: OccurrenceOverride,
  ): Op {
    return this.setOccurrence(taskId, occurrenceDate, { movedTo: to }, mergeWith);
  }

  /** Remove one occurrence from a series. */
  skipOccurrence(
    taskId: string,
    occurrenceDate: string,
    mergeWith?: OccurrenceOverride,
  ): Op {
    return this.setOccurrence(taskId, occurrenceDate, { skipped: true }, mergeWith);
  }

  // -- subtasks --------------------------------------------------------------

  /** Add a checklist line, optionally nested under a sibling. */
  createSubtask(init: {
    parentId: string;
    title?: string;
    sortOrder?: number;
    indent?: number;
    starred?: boolean;
  }): Op {
    const ts = this.clock.next();
    const op = this.base('subtask', newId(), ts);
    op.fields = {
      parentId: init.parentId,
      title: init.title ?? '',
      completed: false,
      sortOrder: init.sortOrder ?? 1024,
      starred: init.starred ?? false,
      indent: init.indent ?? 0,
      deletedAt: null,
    };
    return op;
  }

  /** Append a subtask after the existing ones. */
  appendSubtask(parentId: string, siblings: SubtaskRecord[]): Op {
    let max: number | undefined;
    for (const s of siblings) {
      if (max === undefined || s.fields.sortOrder > max) max = s.fields.sortOrder;
    }
    return this.createSubtask({ parentId, sortOrder: orderAfter(max) });
  }

  updateSubtask(subtaskId: string, changes: Partial<Record<string, unknown>>): Op | null {
    const keys = Object.keys(changes);
    if (keys.length === 0) return null;
    const ts = this.clock.next();
    const op = this.base('subtask', subtaskId, ts);
    op.fields = { ...changes };
    return op;
  }

  deleteSubtask(subtaskId: string, now: number = Date.now()): Op {
    return this.updateSubtask(subtaskId, { deletedAt: now }) as Op;
  }

  // -- settings --------------------------------------------------------------

  updateSettings(changes: Partial<SyncedSettings>): Op | null {
    const keys = Object.keys(changes);
    if (keys.length === 0) return null;
    const ts = this.clock.next();
    const op = this.base('settings', 'global', ts);
    op.fields = { ...changes };
    return op;
  }
}
