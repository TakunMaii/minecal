/**
 * The replica: an in-memory materialisation of the op log.
 *
 * Both the server and every client run this exact class. The server uses it to
 * validate and to answer "what changed since sequence N"; clients use it to hold
 * their working set. Because it is the same code on both sides, a client can
 * never disagree with the server about what a merge produced — the determinism
 * comes from `lww.wins`, which is a total order over (timestamp, deviceId).
 *
 * Usage is always: apply a batch of ops, then read state.
 */

import {
  emptySubtask,
  emptyTask,
  applySubtaskField,
  applyTaskField,
} from './lww.ts';
import type { TaskFieldName, SubtaskFieldName } from './types.ts';
import { isDateString } from './date.ts';
import {
  DEFAULT_SETTINGS,
  TASK_COLORS,
  type OccurrenceOverride,
  type Op,
  type Recurrence,
  type RecurrenceFreq,
  type SubtaskRecord,
  type SyncedSettings,
  type TaskColor,
  type TaskRecord,
} from './types.ts';

/** Outcome of applying one op. */
export interface ApplyResult {
  applied: boolean;
  reason?: 'duplicate' | 'stale' | 'invalid' | 'unknown-entity';
  /** Sequence assigned by the server, when applied there. */
  seq?: number;
}

/** Validate and normalise a recurrence rule arriving from the wire. */
export function sanitizeRecurrence(raw: unknown): Recurrence | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const freq = r.freq;
  if (freq !== 'daily' && freq !== 'weekly' && freq !== 'monthly' && freq !== 'yearly') {
    return null;
  }
  const intervalRaw = typeof r.interval === 'number' ? r.interval : 1;
  const interval = Number.isFinite(intervalRaw) ? Math.min(999, Math.max(1, Math.floor(intervalRaw))) : 1;

  const numArray = (v: unknown, lo: number, hi: number): number[] | undefined => {
    if (!Array.isArray(v)) return undefined;
    const out: number[] = [];
    for (const item of v) {
      if (typeof item !== 'number' || !Number.isInteger(item)) continue;
      if (item < lo || item > hi) continue;
      if (!out.includes(item)) out.push(item);
    }
    return out.length > 0 ? out.sort((a, b) => a - b) : undefined;
  };

  const until = isDateString(r.until) ? (r.until as string) : null;
  const rule: Recurrence = { freq: freq as RecurrenceFreq, interval, until };
  const byWeekday = numArray(r.byWeekday, 0, 6);
  const byMonthDay = numArray(r.byMonthDay, 1, 31);
  const byMonth = numArray(r.byMonth, 1, 12);
  if (byWeekday) rule.byWeekday = byWeekday;
  if (byMonthDay) rule.byMonthDay = byMonthDay;
  if (byMonth) rule.byMonth = byMonth;
  return rule;
}

/** Coerce an incoming field value to the shape the domain expects. */
function normalizeTaskField(field: string, value: unknown): { ok: boolean; value?: unknown } {
  switch (field) {
    case 'title':
    case 'notes':
      return typeof value === 'string' ? { ok: true, value } : { ok: false };
    case 'completed':
      return typeof value === 'boolean' ? { ok: true, value } : { ok: false };
    case 'date':
      return value === null || isDateString(value) ? { ok: true, value } : { ok: false };
    case 'time': {
      if (value === null) return { ok: true, value: null };
      if (typeof value !== 'string') return { ok: false };
      const m = /^(\d{1,2}):(\d{2})$/.exec(value);
      if (!m) return { ok: false };
      const h = Number(m[1]);
      const min = Number(m[2]);
      if (h > 23 || min > 59) return { ok: false };
      return { ok: true, value: `${String(h).padStart(2, '0')}:${m[2]}` };
    }
    case 'color':
      if (value === null) return { ok: true, value: null };
      return typeof value === 'string' && (TASK_COLORS as readonly string[]).includes(value)
        ? { ok: true, value: value as TaskColor }
        : { ok: false };
    case 'recurrence': {
      const rule = sanitizeRecurrence(value);
      if (value !== null && rule === null) return { ok: false };
      return { ok: true, value: rule };
    }
    case 'sortOrder':
      return typeof value === 'number' && Number.isFinite(value) ? { ok: true, value } : { ok: false };
    case 'deletedAt':
      return value === null || (typeof value === 'number' && Number.isFinite(value))
        ? { ok: true, value }
        : { ok: false };
    default:
      return { ok: false };
  }
}

function normalizeSubtaskField(field: string, value: unknown): { ok: boolean; value?: unknown } {
  switch (field) {
    case 'parentId':
      return typeof value === 'string' && value.length > 0 ? { ok: true, value } : { ok: false };
    case 'title':
      return typeof value === 'string' ? { ok: true, value } : { ok: false };
    case 'completed':
    case 'starred':
      return typeof value === 'boolean' ? { ok: true, value } : { ok: false };
    case 'sortOrder':
      return typeof value === 'number' && Number.isFinite(value) ? { ok: true, value } : { ok: false };
    case 'indent':
      return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2
        ? { ok: true, value }
        : { ok: false };
    case 'deletedAt':
      return value === null || (typeof value === 'number' && Number.isFinite(value))
        ? { ok: true, value }
        : { ok: false };
    default:
      return { ok: false };
  }
}

function normalizeOverride(value: unknown): OccurrenceOverride | null {
  if (typeof value !== 'object' || value === null) return null;
  const o = value as Record<string, unknown>;
  const out: OccurrenceOverride = {};
  if (typeof o.completed === 'boolean') out.completed = o.completed;
  if (isDateString(o.movedTo)) out.movedTo = o.movedTo;
  if (typeof o.skipped === 'boolean') out.skipped = o.skipped;
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * An in-memory replica of the user's data.
 *
 * Holds tasks, subtasks, settings and the set of op ids already seen. Sequence
 * numbers belong to the server; clients keep their own parallel list of ops in
 * order so that `sinceSeq` paging works identically on both sides.
 */
export class Replica {
  readonly tasks = new Map<string, TaskRecord>();
  readonly subtasks = new Map<string, SubtaskRecord>();
  settings: SyncedSettings = { ...DEFAULT_SETTINGS };
  settingsClock = 0;
  settingsDevice = '';

  /** Op ids already integrated, for idempotent retries. */
  readonly seenOps = new Set<string>();
  /** Ops in application order, parallel to server sequence numbers. */
  readonly log: Op[] = [];

  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  /**
   * Apply a single op. Returns whether it changed anything, and why not.
   * Invalid ops are rejected rather than throwing, so one bad client cannot
   * break another's sync.
   */
  apply(op: Op): ApplyResult {
    if (this.seenOps.has(op.opId)) return { applied: false, reason: 'duplicate' };
    if (!op.entityId || !op.deviceId || !Number.isFinite(op.ts)) {
      return { applied: false, reason: 'invalid' };
    }

    let changed = false;

    switch (op.entity) {
      case 'task': {
        let task = this.tasks.get(op.entityId);
        if (!task) {
          task = emptyTask(op.entityId, this.now());
          this.tasks.set(op.entityId, task);
        }
        for (const [field, raw] of Object.entries(op.fields)) {
          const norm = normalizeTaskField(field, raw);
          if (!norm.ok) continue;
          if (applyTaskField(task, field as TaskFieldName, norm.value as never, op.ts, op.deviceId)) {
            changed = true;
          }
        }
        // A task whose fields are all beaten into oblivion is not an error; it
        // simply means this op lost every field race.
        break;
      }
      case 'subtask': {
        let sub = this.subtasks.get(op.entityId);
        const incomingParent = typeof op.fields.parentId === 'string' ? op.fields.parentId : null;
        if (!sub) {
          if (!incomingParent) return { applied: false, reason: 'invalid' };
          sub = emptySubtask(op.entityId, incomingParent, this.now());
          this.subtasks.set(op.entityId, sub);
        }
        for (const [field, raw] of Object.entries(op.fields)) {
          const norm = normalizeSubtaskField(field, raw);
          if (!norm.ok) continue;
          if (applySubtaskField(sub, field as SubtaskFieldName, norm.value as never, op.ts, op.deviceId)) {
            changed = true;
          }
        }
        break;
      }
      case 'override': {
        const task = this.tasks.get(op.entityId);
        if (!task) return { applied: false, reason: 'unknown-entity' };
        const occDate = op.fields.date;
        if (!isDateString(occDate)) return { applied: false, reason: 'invalid' };
        const currentTs = task.overrideClocks[occDate];
        const currentDev = task.overrideDevices[occDate];
        const incomingTs = op.ts;
        const won =
          currentTs === undefined ||
          incomingTs > currentTs ||
          (incomingTs === currentTs && op.deviceId > (currentDev ?? ''));
        if (!won) return { applied: false, reason: 'stale' };

        const incoming = normalizeOverride(op.fields.value) ?? {};
        task.overrides[occDate] = incoming;
        task.overrideClocks[occDate] = incomingTs;
        task.overrideDevices[occDate] = op.deviceId;
        changed = true;
        break;
      }
      case 'settings': {
        const s = op.fields as Partial<SyncedSettings>;
        const won =
          this.settingsClock === 0 ||
          op.ts > this.settingsClock ||
          (op.ts === this.settingsClock && op.deviceId > this.settingsDevice);
        if (!won) return { applied: false, reason: 'stale' };
        const next: SyncedSettings = { ...this.settings };
        if (s.weekStartsOn === 0 || s.weekStartsOn === 1) next.weekStartsOn = s.weekStartsOn;
        if (s.colorMode === 'light' || s.colorMode === 'dark' || s.colorMode === 'system') {
          next.colorMode = s.colorMode;
        }
        if (typeof s.accent === 'string' && /^#[0-9a-fA-F]{6}$/.test(s.accent)) next.accent = s.accent;
        if (typeof s.background === 'string' && /^#[0-9a-fA-F]{6}$/.test(s.background)) {
          next.background = s.background;
        }
        if (typeof s.showSomeday === 'boolean') next.showSomeday = s.showSomeday;
        if (typeof s.highlightTimed === 'boolean') next.highlightTimed = s.highlightTimed;
        this.settings = next;
        this.settingsClock = op.ts;
        this.settingsDevice = op.deviceId;
        changed = true;
        break;
      }
      default:
        return { applied: false, reason: 'invalid' };
    }

    this.seenOps.add(op.opId);
    this.log.push(op);
    return { applied: changed };
  }

  /** Apply many ops in order, returning how many actually changed state. */
  applyAll(ops: Op[]): number {
    let n = 0;
    for (const op of ops) if (this.apply(op).applied) n++;
    return n;
  }

  /** The highest HLC value this replica has observed, for seeding a clock. */
  maxTimestamp(): number {
    let max = Math.max(this.settingsClock, 0);
    for (const t of this.tasks.values()) {
      for (const v of Object.values(t.clocks)) if (typeof v === 'number' && v > max) max = v;
      for (const v of Object.values(t.overrideClocks)) if (v > max) max = v;
    }
    for (const s of this.subtasks.values()) {
      for (const v of Object.values(s.clocks)) if (typeof v === 'number' && v > max) max = v;
    }
    return max;
  }

  /** Live (non-deleted) tasks, in insertion order. */
  liveTasks(): TaskRecord[] {
    const out: TaskRecord[] = [];
    for (const t of this.tasks.values()) if (t.fields.deletedAt === null) out.push(t);
    return out;
  }

  /** Live subtasks belonging to `parentId`, ordered by sortOrder. */
  subtasksOf(parentId: string): SubtaskRecord[] {
    const out: SubtaskRecord[] = [];
    for (const s of this.subtasks.values()) {
      if (s.fields.deletedAt === null && s.fields.parentId === parentId) out.push(s);
    }
    return out.sort((a, b) => a.fields.sortOrder - b.fields.sortOrder);
  }

  /**
   * Drop tombstones older than `cutoff`. Safe only once every device has
   * acknowledged a sequence past the deletion; the server decides when.
   */
  reapTombstones(cutoff: number): number {
    let n = 0;
    for (const [id, t] of this.tasks) {
      const deleted = t.fields.deletedAt;
      if (deleted !== null && deleted < cutoff && (t.clocks.deletedAt ?? 0) < cutoff) {
        this.tasks.delete(id);
        n++;
      }
    }
    for (const [id, s] of this.subtasks) {
      const deleted = s.fields.deletedAt;
      if (deleted !== null && deleted < cutoff) {
        this.subtasks.delete(id);
        n++;
      }
    }
    return n;
  }
}
