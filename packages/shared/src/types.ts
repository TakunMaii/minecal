/**
 * The MineCal domain model and wire protocol.
 *
 * ## Why records and fields
 *
 * Sync is expressed as a log of small *field* writes rather than whole-record
 * overwrites. If two devices edit the same task at once — one retitles it, the
 * other changes its colour — a record-level scheme would discard one of those
 * edits. Field-level merging keeps both, which is what users expect and what
 * makes conflict resolution almost invisible in practice.
 *
 * Every record therefore carries, per field, the timestamp of the last write
 * that won. See `lww.ts` for the comparison rule and `hlc.ts` for how
 * timestamps are produced.
 */

/** Named colours, matching Tweek's production palette. */
export const TASK_COLORS = [
  'pink',
  'yellowish',
  'black',
  'grey',
  'cornflower',
  'mango',
  'greenish',
  'lilac',
] as const;
export type TaskColor = (typeof TASK_COLORS)[number];

/** Hex values for each named colour (Tweek's shipped theme object). */
export const COLOR_HEX: Record<TaskColor, string> = {
  pink: '#CD2C54',
  yellowish: '#FDEF5D',
  black: '#161616',
  grey: '#C2C2C2',
  cornflower: '#5167F4',
  mango: '#FFAF23',
  greenish: '#21FFA1',
  lilac: '#D95CFE',
};

/** Text colour to use on top of each swatch, chosen for contrast. */
export const COLOR_TEXT: Record<TaskColor, string> = {
  pink: '#FFFFFF',
  yellowish: '#000000',
  black: '#FFFFFF',
  grey: '#000000',
  cornflower: '#FFFFFF',
  mango: '#000000',
  greenish: '#000000',
  lilac: '#000000',
};

// ---------------------------------------------------------------------------
// Recurrence
// ---------------------------------------------------------------------------

export type RecurrenceFreq = 'daily' | 'weekly' | 'monthly' | 'yearly';

/**
 * A repeat rule. `interval` is "every N" of `freq`; the `by*` arrays narrow
 * which occurrences inside a period count. Mirrors the presets Tweek offers
 * (daily, weekly, weekdays, biweekly, monthly, yearly, custom).
 */
export interface Recurrence {
  freq: RecurrenceFreq;
  interval: number;
  /** Days of week, 0 = Sunday … 6 = Saturday. Used when freq is 'weekly'. */
  byWeekday?: number[];
  /** Days of month, 1–31. Used when freq is 'monthly'. */
  byMonthDay?: number[];
  /** Months, 1–12. Used when freq is 'yearly'. */
  byMonth?: number[];
  /** `null` means the series never ends. */
  until: string | null;
}

export const RECURRENCE_PRESETS: { id: string; label: string; rule: Recurrence }[] = [
  { id: 'daily', label: 'Daily', rule: { freq: 'daily', interval: 1, until: null } },
  {
    id: 'weekdays',
    label: 'Weekdays',
    rule: { freq: 'weekly', interval: 1, byWeekday: [1, 2, 3, 4, 5], until: null },
  },
  { id: 'weekly', label: 'Weekly', rule: { freq: 'weekly', interval: 1, until: null } },
  { id: 'biweekly', label: 'Biweekly', rule: { freq: 'weekly', interval: 2, until: null } },
  { id: 'monthly', label: 'Monthly', rule: { freq: 'monthly', interval: 1, until: null } },
  { id: 'yearly', label: 'Yearly', rule: { freq: 'yearly', interval: 1, until: null } },
];

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

/**
 * A single occurrence-level override.
 *
 * Repeated tasks are *not* expanded into rows in the database — only the rule is
 * stored, and occurrences are generated at render time. Anything that differs
 * for one particular day is recorded here instead:
 *
 *   completed  – this occurrence was ticked (or unticked)
 *   movedTo    – this occurrence was dragged to a different day
 *   skipped    – this occurrence was deleted from the series
 *
 * This is exactly Tweek's semantics, where dragging a repeating task "takes
 * that day out of the series".
 */
export interface OccurrenceOverride {
  completed?: boolean;
  movedTo?: string;
  skipped?: boolean;
}

/** Fields of a task that participate in last-writer-wins merging. */
export interface TaskFields {
  title: string;
  notes: string;
  completed: boolean;
  /** Local calendar day, or null when the task lives in Someday. */
  date: string | null;
  /** `HH:mm`, or null. Optional; tasks are never laid out by time. */
  time: string | null;
  color: TaskColor | null;
  recurrence: Recurrence | null;
  /** Fractional index for manual ordering within a day. */
  sortOrder: number;
  /** Non-null marks the task deleted; soft delete keeps sync simple. */
  deletedAt: number | null;
}

export type TaskFieldName = keyof TaskFields;

/** The subset of task fields a client may write. */
export const TASK_FIELD_NAMES: TaskFieldName[] = [
  'title', 'notes', 'completed', 'date', 'time',
  'color', 'recurrence', 'sortOrder', 'deletedAt',
];

/** A task materialised from the log, plus the clock behind each field. */
export interface TaskRecord {
  id: string;
  fields: TaskFields;
  /** Winning timestamp for each field, used to resolve the next write. */
  clocks: Partial<Record<TaskFieldName, number>>;
  /** Device that made the winning write for each field. */
  devices: Partial<Record<TaskFieldName, string>>;
  /** Occurrence-level overrides, keyed by the occurrence's original day. */
  overrides: Record<string, OccurrenceOverride>;
  /**
   * Winning timestamp per overridden occurrence. An override is merged as a
   * whole object rather than per sub-field: a user either ticks, drags or skips
   * one occurrence, and two devices editing the *same* occurrence at the same
   * instant is rare enough that whole-object LWW is the right trade for
   * simplicity.
   */
  overrideClocks: Record<string, number>;
  overrideDevices: Record<string, string>;
  createdAt: number;
}

/** Fields of a subtask (a checklist line inside a task). */
export interface SubtaskFields {
  /** Owning task id. */
  parentId: string;
  title: string;
  completed: boolean;
  /** Fractional index for ordering inside the checklist. */
  sortOrder: number;
  /** Pinned above the divider, mirroring Tweek's "star". */
  starred: boolean;
  /** Indentation depth: 0 = top level, 1 = nested, 2 = heading level. */
  indent: number;
  deletedAt: number | null;
}

export type SubtaskFieldName = keyof SubtaskFields;

/** The subset of subtask fields a client may write. */
export const SUBTASK_FIELD_NAMES: SubtaskFieldName[] = [
  'parentId', 'title', 'completed', 'sortOrder', 'starred', 'indent', 'deletedAt',
];

export interface SubtaskRecord {
  id: string;
  fields: SubtaskFields;
  clocks: Partial<Record<SubtaskFieldName, number>>;
  devices: Partial<Record<SubtaskFieldName, string>>;
  createdAt: number;
}

/**
 * Settings are per-device rather than synced, except for the small set the user
 * expects to follow them between machines (week start, colour mode, theme).
 */
export interface SyncedSettings {
  weekStartsOn: 0 | 1;
  colorMode: 'light' | 'dark' | 'system';
  accent: string;
  background: string;
  showSomeday: boolean;
  highlightTimed: boolean;
}

export const DEFAULT_SETTINGS: SyncedSettings = {
  weekStartsOn: 1,
  colorMode: 'system',
  accent: '#5167F4',
  background: '#FFFFFF',
  showSomeday: true,
  highlightTimed: true,
};

// ---------------------------------------------------------------------------
// Op log
// ---------------------------------------------------------------------------

export type EntityKind = 'task' | 'subtask' | 'override' | 'settings';

/**
 * One field-level write.
 *
 * `ts` is an HLC value covering *all* fields in this op; a single user action
 * normally touches several fields at once and they should share a timestamp so
 * that the author's intent stays together.
 */
export interface Op {
  /** Unique per op, used to make retries idempotent. */
  opId: string;
  deviceId: string;
  entity: EntityKind;
  entityId: string;
  /** Packed HLC timestamp; see hlc.ts. */
  ts: number;
  /** Only the fields this op actually changed. */
  fields: Record<string, unknown>;
  /**
   * The server's sequence number for this op.
   *
   * Assigned by the server on append and echoed back to clients, which use it
   * only for local ordering and log trimming. Clients must **not** invent one:
   * an earlier revision numbered incoming ops by incrementing its own cursor,
   * so after the server's log was reset every client re-numbered the same ops
   * from 1 — five different ops ended up sharing `seq 1`, and a device's local
   * ordering stopped corresponding to anything real.
   *
   * Absent on ops a client is about to send, present on ops it receives.
   */
  seq?: number;
}

/** A client's request to the sync endpoint. */
export interface SyncRequest {
  deviceId: string;
  /** Highest server sequence the client has already integrated; 0 for a fresh client. */
  sinceSeq: number;
  /** Ops the client has produced but not yet had acknowledged. */
  ops: Op[];
}

/** The server's reply. */
export interface SyncResponse {
  /** Ops with `seq > sinceSeq`, in ascending order. */
  ops: Op[];
  /** Highest sequence now stored, to send as `sinceSeq` next time. */
  lastSeq: number;
  /** `opId`s from the request that are now durably stored. */
  acked: string[];
  /** Server time, so clients can notice a badly skewed clock. */
  serverTime: number;
  /** Current sync generation; a higher value asks clients to refetch state. */
  generation: number;
}

export interface SyncError {
  error: string;
  message: string;
}
