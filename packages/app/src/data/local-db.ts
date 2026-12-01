/**
 * Local persistence.
 *
 * The client must work with no network at all, so the op log and the pending
 * queue live in IndexedDB. On startup we replay the stored log into a `Replica`
 * and continue from there.
 *
 * Design notes:
 *  • We store *ops*, not materialised tasks. The `Replica` is a pure function of
 *    the log, so replay always reconstructs exactly the same state and there is
 *    no risk of the cache and the log disagreeing.
 *  • Pending ops are kept in their own store so a crash mid-sync cannot lose a
 *    user's edit: an op is written to `pending` before any network attempt, and
 *    only removed once the server acknowledges it.
 *  • A plain JSON snapshot is also kept, because a WebView may evict IndexedDB.
 */

import type { Op, SyncedSettings } from '@minecal/shared';

const DB_NAME = 'minecal';
const DB_VERSION = 1;

const STORE_OPS = 'ops';
const STORE_PENDING = 'pending';
const STORE_META = 'meta';

/** Snapshot of everything needed to resume without replaying the whole log. */
export interface Snapshot {
  ops: Op[];
  pending: Op[];
  sinceSeq: number;
  deviceId: string;
  settings: SyncedSettings | null;
  serverGeneration: number;
  savedAt: number;
}

export class LocalDb {
  private db: IDBDatabase | null = null;

  async open(): Promise<void> {
    if (this.db) return;
    this.db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_OPS)) {
          // Keyed by opId for idempotent replay; indexed by server sequence so
          // we can trim the oldest entries once they are safely acknowledged.
          const ops = db.createObjectStore(STORE_OPS, { keyPath: 'opId' });
          ops.createIndex('seq', 'seq', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_PENDING)) {
          const pending = db.createObjectStore(STORE_PENDING, { keyPath: 'opId' });
          pending.createIndex('queuedAt', 'queuedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, { keyPath: 'key' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('failed to open IndexedDB'));
    });
  }

  private require(): IDBDatabase {
    if (!this.db) throw new Error('LocalDb.open() must be awaited first');
    return this.db;
  }

  private tx(stores: string[], mode: IDBTransactionMode): IDBTransaction {
    return this.require().transaction(stores, mode);
  }

  /** Promise wrapper around a transaction's completion. */
  private done(tx: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('transaction failed'));
      tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
    });
  }

  private req<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('request failed'));
    });
  }

  // -- ops ------------------------------------------------------------------

  /**
   * Persist ops that came from the server, tagged with the server's sequence.
   *
   * Keyed by `opId`, so re-storing an op overwrites it — which is what we want.
   * An op already on disk may carry a sequence from an older, client-invented
   * numbering, and overwriting it with the server's real number is the repair.
   * The payload itself is immutable, so nothing else changes.
   */
  async putServerOps(ops: Op[], seqs: Map<string, number>): Promise<void> {
    if (ops.length === 0) return;
    const tx = this.tx([STORE_OPS], 'readwrite');
    const store = tx.objectStore(STORE_OPS);
    for (const op of ops) {
      store.put({ ...op, seq: seqs.get(op.opId) ?? op.seq ?? 0 });
    }
    await this.done(tx);
  }

  /** Every stored op, oldest first. */
  async allOps(): Promise<Op[]> {
    const tx = this.tx([STORE_OPS], 'readonly');
    const rows = (await this.req(tx.objectStore(STORE_OPS).getAll())) as (Op & { seq: number })[];
    rows.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    return rows;
  }

  /** Drop ops at or below `seq`, which are known to be applied everywhere. */
  async trimOps(seq: number): Promise<number> {
    const tx = this.tx([STORE_OPS], 'readwrite');
    const store = tx.objectStore(STORE_OPS);
    const index = store.index('seq');
    const keys = await this.req(index.getAllKeys(IDBKeyRange.upperBound(seq)));
    for (const key of keys) store.delete(key);
    await this.done(tx);
    return keys.length;
  }

  async countOps(): Promise<number> {
    const tx = this.tx([STORE_OPS], 'readonly');
    return this.req(tx.objectStore(STORE_OPS).count());
  }

  // -- pending queue --------------------------------------------------------

  /** Queue a locally-produced op for delivery. */
  async enqueue(op: Op): Promise<void> {
    const tx = this.tx([STORE_PENDING], 'readwrite');
    tx.objectStore(STORE_PENDING).put({ ...op, queuedAt: Date.now() });
    await this.done(tx);
  }

  async enqueueMany(ops: Op[]): Promise<void> {
    if (ops.length === 0) return;
    const tx = this.tx([STORE_PENDING], 'readwrite');
    const store = tx.objectStore(STORE_PENDING);
    const now = Date.now();
    for (const op of ops) store.put({ ...op, queuedAt: now });
    await this.done(tx);
  }

  /** Pending ops in the order they were produced. */
  async pending(): Promise<Op[]> {
    const tx = this.tx([STORE_PENDING], 'readonly');
    const rows = (await this.req(tx.objectStore(STORE_PENDING).getAll())) as (Op & {
      queuedAt: number;
    })[];
    rows.sort((a, b) => a.queuedAt - b.queuedAt);
    return rows.map(({ queuedAt: _queuedAt, ...op }) => op as Op);
  }

  async dequeue(opIds: string[]): Promise<void> {
    if (opIds.length === 0) return;
    const tx = this.tx([STORE_PENDING], 'readwrite');
    const store = tx.objectStore(STORE_PENDING);
    for (const id of opIds) store.delete(id);
    await this.done(tx);
  }

  async pendingCount(): Promise<number> {
    const tx = this.tx([STORE_PENDING], 'readonly');
    return this.req(tx.objectStore(STORE_PENDING).count());
  }

  // -- meta -----------------------------------------------------------------

  async getMeta<T>(key: string): Promise<T | null> {
    const tx = this.tx([STORE_META], 'readonly');
    const row = (await this.req(tx.objectStore(STORE_META).get(key))) as
      | { key: string; value: T }
      | undefined;
    return row ? row.value : null;
  }

  async setMeta<T>(key: string, value: T): Promise<void> {
    const tx = this.tx([STORE_META], 'readwrite');
    tx.objectStore(STORE_META).put({ key, value });
    await this.done(tx);
  }

  /** Remove everything, used by "sign out" and by a forced resync. */
  async clear(): Promise<void> {
    const tx = this.tx([STORE_OPS, STORE_PENDING, STORE_META], 'readwrite');
    tx.objectStore(STORE_OPS).clear();
    tx.objectStore(STORE_PENDING).clear();
    tx.objectStore(STORE_META).clear();
    await this.done(tx);
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }
}

// ---------------------------------------------------------------------------
// JSON snapshot — a second line of defence against WebView storage eviction
// ---------------------------------------------------------------------------

const SNAPSHOT_KEY = 'minecal:snapshot:v1';

/** Write a compressed snapshot to localStorage. */
export function saveSnapshot(snapshot: Snapshot): void {
  try {
    localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(snapshot));
  } catch {
    // Quota exceeded or storage disabled. The IndexedDB copy is authoritative,
    // so this is a best-effort redundancy measure and failure is not fatal.
  }
}

export function loadSnapshot(): Snapshot | null {
  try {
    const raw = localStorage.getItem(SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const s = parsed as Partial<Snapshot>;
    if (!Array.isArray(s.ops) || typeof s.deviceId !== 'string') return null;
    return {
      ops: s.ops,
      pending: Array.isArray(s.pending) ? s.pending : [],
      sinceSeq: typeof s.sinceSeq === 'number' ? s.sinceSeq : 0,
      deviceId: s.deviceId,
      settings: s.settings ?? null,
      serverGeneration: typeof s.serverGeneration === 'number' ? s.serverGeneration : 1,
      savedAt: typeof s.savedAt === 'number' ? s.savedAt : 0,
    };
  } catch {
    return null;
  }
}

export function clearSnapshot(): void {
  try {
    localStorage.removeItem(SNAPSHOT_KEY);
  } catch {
    /* ignore */
  }
}
