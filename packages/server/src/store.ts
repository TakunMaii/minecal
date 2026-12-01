/**
 * SQLite persistence for the op log.
 *
 * ## Why the log *is* the database
 *
 * MineCal's server is a relay, not an authority. Clients hold the truth and
 * reconcile with each other through the merge rules in `@minecal/shared`. That
 * means the server's only real job is to remember every op it has accepted, in a
 * total order, so that a client coming back online can ask "what happened since
 * sequence N?" and get a consistent answer.
 *
 * The schema is therefore deliberately minimal: one append-only table plus a
 * couple of small bookkeeping tables. There is no need to materialise tasks
 * server-side at all, which removes an entire class of "server and client
 * disagree" bugs and keeps writes to a single INSERT.
 *
 * We use Node's built-in `node:sqlite`, so there is no native module to compile
 * and deployment is just "copy the source and run node".
 */

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import type { Op } from '@minecal/shared';

/** Row shape of the ops table as SQLite returns it. */
interface OpRow {
  seq: number;
  op_id: string;
  device_id: string;
  entity: string;
  entity_id: string;
  ts: number;
  fields: string;
  received_at: number;
}

/** Longest op payload we accept, as a guard against a hostile or buggy client. */
const MAX_PAYLOAD_BYTES = 1024 * 1024; // 1 MiB

export interface AppendResult {
  /** Ops that were newly stored. */
  stored: number;
  /** Op ids that were already present; the client may treat them as acked. */
  duplicates: string[];
  /** Ops rejected outright, with the reason. */
  rejected: { opId: string; reason: string }[];
}

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.migrate();
  }

  private migrate(): void {
    // WAL keeps readers (a syncing client) from blocking the writer, which
    // matters because a sync request both reads and writes.
    if (this.db) this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.db.exec('PRAGMA foreign_keys = ON');

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ops (
        seq         INTEGER PRIMARY KEY AUTOINCREMENT,
        op_id       TEXT    NOT NULL UNIQUE,
        device_id   TEXT    NOT NULL,
        entity      TEXT    NOT NULL,
        entity_id   TEXT    NOT NULL,
        ts          INTEGER NOT NULL,
        fields      TEXT    NOT NULL,
        received_at INTEGER NOT NULL
      );

      -- Clients fetch everything newer than a sequence, so this is the hot path.
      CREATE INDEX IF NOT EXISTS idx_ops_seq ON ops (seq);

      -- Used to prune a runaway device and to report per-device statistics.
      CREATE INDEX IF NOT EXISTS idx_ops_device ON ops (device_id, seq);

      CREATE TABLE IF NOT EXISTS devices (
        device_id   TEXT PRIMARY KEY,
        first_seen  INTEGER NOT NULL,
        last_seen   INTEGER NOT NULL,
        last_seq    INTEGER NOT NULL DEFAULT 0,
        label       TEXT
      );

      CREATE TABLE IF NOT EXISTS meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    if (this.getMeta('generation') === null) this.setMeta('generation', '1');
    if (this.getMeta('created_at') === null) {
      this.setMeta('created_at', String(Date.now()));
    }
  }

  // -- meta -----------------------------------------------------------------

  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  /** Bumped to ask every client to discard its cursors and resynchronise. */
  generation(): number {
    const raw = this.getMeta('generation');
    return raw === null ? 1 : Number(raw) || 1;
  }

  /**
   * Bumped to ask every client to discard its cursor and resynchronise.
   *
   * Any event that can make a client's `sinceSeq` meaningless must bump this,
   * because a client only refetches from zero when it sees a higher generation.
   * Without a bump the client keeps a cursor pointing into a log that no longer
   * looks the way it did, and silently misses whatever falls in the gap.
   */
  bumpGeneration(): number {
    const next = this.generation() + 1;
    this.setMeta('generation', String(next));
    return next;
  }

  /** Highest sequence currently stored, or 0 for an empty log. */
  lastSeq(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM ops').get() as
      | { s: number }
      | undefined;
    return row ? Number(row.s) : 0;
  }

  /**
   * Highest sequence this store has ever issued.
   *
   * Persisted, so a restart does not forget it and mistake a shortened log for a
   * normal one. Without persistence the guard would only work within one process
   * lifetime, which is exactly when an operator is least likely to be resetting
   * anything.
   */
  private highWater(): number {
    const raw = this.getMeta('seq_high_water');
    return raw === null ? 0 : Number(raw) || 0;
  }

  /**
   * Record the log's current maximum, bumping the generation if it went
   * backwards.
   *
   * This is the safety net for a log that was *reset* rather than appended to.
   * `seq` is an AUTOINCREMENT primary key, so deleting rows does not restart it
   * and everything looks normal. But dropping and recreating the table, restoring
   * an older backup, or truncating the tail all lower the maximum. A client whose
   * cursor then sits above it asks for "ops after N", receives nothing, and
   * concludes it is up to date — measured, three ops became permanently invisible
   * to such a client because nothing told it to refetch.
   *
   * Deliberately errs towards refetching: a wrong bump costs one client a full
   * resync, a missed one costs data.
   */
  private observeSequence(): void {
    const current = this.lastSeq();
    const high = this.highWater();

    if (current > high) {
      this.setMeta('seq_high_water', String(current));
    } else if (current < high) {
      this.bumpGeneration();
      this.setMeta('seq_high_water', String(current));
    }
  }

  /** True when an op id has already been stored. */
  hasOp(opId: string): boolean {
    const row = this.db.prepare('SELECT 1 AS x FROM ops WHERE op_id = ?').get(opId);
    return row !== undefined;
  }

  /**
   * Append ops, skipping ones already present.
   *
   * The whole batch runs in one transaction so that a client either gets its
   * ops durably stored or gets a clean failure — never a partial write it cannot
   * reason about.
   */
  append(ops: Op[]): AppendResult {
    const duplicates: string[] = [];
    const rejected: { opId: string; reason: string }[] = [];
    const fresh: Op[] = [];

    for (const op of ops) {
      const invalid = validateOp(op);
      if (invalid) {
        rejected.push({ opId: op.opId ?? '(missing)', reason: invalid });
        continue;
      }
      if (this.hasOp(op.opId)) {
        duplicates.push(op.opId);
        continue;
      }
      fresh.push(op);
    }

    if (fresh.length === 0) return { stored: 0, duplicates, rejected };

    const insert = this.db.prepare(
      `INSERT INTO ops (op_id, device_id, entity, entity_id, ts, fields, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const now = Date.now();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const op of fresh) {
        insert.run(
          op.opId,
          op.deviceId,
          op.entity,
          op.entityId,
          op.ts,
          JSON.stringify(op.fields),
          now,
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    for (const op of fresh) this.touchDevice(op.deviceId, now);

    // Guard against a log that was reset rather than appended to. Checking here
    // means the generation is corrected before any client is next told it is up
    // to date.
    this.observeSequence();

    return { stored: fresh.length, duplicates, rejected };
  }

  /** Ops with `seq > sinceSeq`, ascending. `limit` bounds one response. */
  since(sinceSeq: number, limit: number): Op[] {
    // A truncated tail is invisible to the write path, because nothing gets
    // appended afterwards. Checking on read is what catches it before a client is
    // told it is up to date.
    this.observeSequence();

    const rows = this.db
      .prepare(
        `SELECT seq, op_id, device_id, entity, entity_id, ts, fields, received_at
         FROM ops WHERE seq > ? ORDER BY seq ASC LIMIT ?`,
      )
      .all(sinceSeq, limit) as unknown as OpRow[];
    return rows.map(rowToOp);
  }

  /** Total number of stored ops. */
  count(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM ops').get() as { n: number } | undefined;
    return row ? Number(row.n) : 0;
  }

  /**
   * Delete ops older than `beforeSeq`, but only ones every known device has
   * already acknowledged. Returns how many rows went away.
   *
   * Compaction is what keeps the log from growing without bound. It is safe only
   * because a client that has acknowledged sequence N never needs N or lower
   * again.
   */
  compact(beforeSeq: number): number {
    const minAcked = this.minAckedSeq();
    if (minAcked === null) return 0;
    const cutoff = Math.min(beforeSeq, minAcked);
    if (cutoff <= 0) return 0;
    const result = this.db.prepare('DELETE FROM ops WHERE seq <= ?').run(cutoff);
    return Number(result.changes ?? 0);
  }

  /** Lowest `last_seq` across all devices; null when no device has synced. */
  minAckedSeq(): number | null {
    const row = this.db.prepare('SELECT MIN(last_seq) AS m, COUNT(*) AS n FROM devices').get() as
      | { m: number | null; n: number }
      | undefined;
    if (!row || Number(row.n) === 0 || row.m === null) return null;
    return Number(row.m);
  }

  /**
   * Compact when the log has grown past `threshold`, but only up to what every
   * device has acknowledged, and always leaving a generous tail behind.
   *
   * The tail matters: a device that is merely offline for a while — rather than
   * permanently gone — should still be able to catch up incrementally instead of
   * being forced into a full resync.
   */
  maybeCompact(threshold: number): number {
    if (threshold <= 0) return 0;
    if (this.count() < threshold) return 0;
    const acked = this.minAckedSeq();
    if (acked === null || acked <= 0) return 0;
    const keep = Math.floor(threshold / 2);
    const cutoff = acked - keep;
    return cutoff > 0 ? this.compact(cutoff) : 0;
  }

  // -- devices --------------------------------------------------------------

  private touchDevice(deviceId: string, now: number): void {
    this.db
      .prepare(
        `INSERT INTO devices (device_id, first_seen, last_seen)
         VALUES (?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET last_seen = excluded.last_seen`,
      )
      .run(deviceId, now, now);
  }

  /** Record how far a device has caught up, which gates compaction. */
  ackDevice(deviceId: string, seq: number): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO devices (device_id, first_seen, last_seen, last_seq)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET
           last_seen = excluded.last_seen,
           last_seq  = MAX(devices.last_seq, excluded.last_seq)`,
      )
      .run(deviceId, now, now, seq);
  }

  listDevices(): { deviceId: string; firstSeen: number; lastSeen: number; lastSeq: number }[] {
    const rows = this.db
      .prepare('SELECT device_id, first_seen, last_seen, last_seq FROM devices ORDER BY last_seen DESC')
      .all() as unknown as {
      device_id: string;
      first_seen: number;
      last_seen: number;
      last_seq: number;
    }[];
    return rows.map((r) => ({
      deviceId: r.device_id,
      firstSeen: r.first_seen,
      lastSeen: r.last_seen,
      lastSeq: r.last_seq,
    }));
  }

  close(): void {
    this.db.close();
  }
}

/** Turn a database row into an `Op`, tolerating a corrupt payload. */
function rowToOp(row: OpRow): Op {
  let fields: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.fields);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      fields = parsed as Record<string, unknown>;
    }
  } catch {
    fields = {};
  }
  return {
    opId: row.op_id,
    deviceId: row.device_id,
    entity: row.entity as Op['entity'],
    entityId: row.entity_id,
    ts: row.ts,
    fields,
    // The real sequence number, so clients store what the server actually
    // assigned rather than inventing their own.
    seq: row.seq,
  };
}

/** Structural validation. Returns an error string, or null when the op is fine. */
export function validateOp(op: unknown): string | null {
  if (!op || typeof op !== 'object') return 'not an object';
  const o = op as Record<string, unknown>;

  if (typeof o.opId !== 'string' || o.opId.length === 0 || o.opId.length > 128) {
    return 'bad opId';
  }
  if (typeof o.deviceId !== 'string' || o.deviceId.length === 0 || o.deviceId.length > 128) {
    return 'bad deviceId';
  }
  if (typeof o.entityId !== 'string' || o.entityId.length === 0 || o.entityId.length > 128) {
    return 'bad entityId';
  }
  if (o.entity !== 'task' && o.entity !== 'subtask' && o.entity !== 'override' && o.entity !== 'settings') {
    return 'bad entity';
  }
  if (typeof o.ts !== 'number' || !Number.isFinite(o.ts) || o.ts < 0) return 'bad ts';
  if (!o.fields || typeof o.fields !== 'object' || Array.isArray(o.fields)) return 'bad fields';

  let encoded: string;
  try {
    encoded = JSON.stringify(o.fields);
  } catch {
    return 'unserialisable fields';
  }
  if (encoded.length > MAX_PAYLOAD_BYTES) return 'payload too large';

  return null;
}
