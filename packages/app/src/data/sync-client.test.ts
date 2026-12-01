/**
 * Sync-integration tests for the client.
 *
 * These exercise the `SyncClient` against a fake server that speaks the real
 * protocol, covering the paths that are hard to reach by clicking around: the
 * offline queue surviving a failed request, conflict resolution arriving from the
 * server, and a generation bump forcing a full resync.
 *
 * IndexedDB is not available in Node, so `LocalDb` is replaced with an in-memory
 * stand-in that implements the same surface. That keeps the test focused on the
 * sync logic rather than on browser storage.
 */

import { describe, expect, it, beforeEach } from 'vitest';

import { Hlc, OpBuilder, Replica, type Op, type SyncResponse } from '@minecal/shared';

import { SyncClient, type SyncTransport } from './sync-client.ts';
import type { Snapshot } from './local-db.ts';
import type { LocalDb } from './local-db.ts';

/** In-memory stand-in for the IndexedDB-backed store. */
class MemoryDb {
  ops = new Map<string, Op & { seq?: number }>();
  pendingOps = new Map<string, Op & { queuedAt: number }>();
  meta = new Map<string, unknown>();
  private clock = 0;

  async open(): Promise<void> {}
  async putServerOps(ops: Op[]): Promise<void> {
    for (const op of ops) this.ops.set(op.opId, op);
  }
  async allOps(): Promise<Op[]> {
    return [...this.ops.values()];
  }
  async trimOps(seq: number): Promise<number> {
    let n = 0;
    for (const [id, op] of this.ops) {
      if ((op.seq ?? 0) <= seq) {
        this.ops.delete(id);
        n++;
      }
    }
    return n;
  }
  async countOps(): Promise<number> {
    return this.ops.size;
  }
  async enqueue(op: Op): Promise<void> {
    this.pendingOps.set(op.opId, { ...op, queuedAt: ++this.clock });
  }
  async enqueueMany(ops: Op[]): Promise<void> {
    for (const op of ops) await this.enqueue(op);
  }
  async pending(): Promise<Op[]> {
    return [...this.pendingOps.values()].sort((a, b) => a.queuedAt - b.queuedAt);
  }
  async dequeue(ids: string[]): Promise<void> {
    for (const id of ids) this.pendingOps.delete(id);
  }
  async pendingCount(): Promise<number> {
    return this.pendingOps.size;
  }
  async getMeta<T>(key: string): Promise<T | null> {
    return (this.meta.get(key) as T) ?? null;
  }
  async setMeta<T>(key: string, value: T): Promise<void> {
    this.meta.set(key, value);
  }
  async clear(): Promise<void> {
    this.ops.clear();
    this.pendingOps.clear();
    this.meta.clear();
  }
  close(): void {}
}

/** A fake server holding an op log, so two clients can converge through it. */
class FakeServer implements SyncTransport {
  private log: Op[] = [];
  generation = 1;
  /** When true, every request fails — used to simulate being offline. */
  offline = false;
  /** Ops the server has accepted, for assertions. */
  get stored(): Op[] {
    return this.log;
  }

  async sync(body: { deviceId: string; sinceSeq: number; ops: Op[] }): Promise<SyncResponse> {
    if (this.offline) throw new Error('network down');

    const acked: string[] = [];
    for (const op of body.ops) {
      if (this.log.some((existing) => existing.opId === op.opId)) {
        acked.push(op.opId);
        continue;
      }
      this.log.push(op);
      acked.push(op.opId);
    }

    // Note: a real server also returns ops the client just pushed. The client
    // tolerates that via the duplicate check, so exercising it here is useful.
    return {
      ops: this.log.slice(body.sinceSeq),
      lastSeq: this.log.length,
      acked,
      serverTime: Date.now(),
      generation: this.generation,
    };
  }

  async wait(): Promise<void> {
    // Never resolves promptly; the client's abort signal ends it.
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function makeClient(server: FakeServer, deviceId: string) {
  const db = new MemoryDb();
  const replica = new Replica();
  const client = new SyncClient({
    transport: server,
    db: db as unknown as LocalDb,
    deviceId,
    replica,
  });
  const builder = new OpBuilder(deviceId, new Hlc(1_000_000 * 1024));
  return { client, db, replica, builder };
}

let server: FakeServer;

beforeEach(() => {
  server = new FakeServer();
});

describe('sync client', () => {
  it('pushes a committed op and clears it from the pending queue', async () => {
    const { client, db, builder } = makeClient(server, 'dev-a');
    await client.hydrate();

    const op = builder.createTask({ title: 'Buy milk', date: '2026-11-30' });
    // `commit` resolves once delivery has been attempted, so the assertions
    // below observe a settled state rather than racing the request.
    await client.commit(op);

    expect(server.stored).toHaveLength(1);
    expect(await db.pendingCount()).toBe(0);
    expect(client.getState().pendingCount).toBe(0);
    expect(client.getState().status).toBe('idle');
  });

  it('keeps a mutation locally and queued while offline', async () => {
    server.offline = true;
    const { client, db, builder } = makeClient(server, 'dev-a');
    await client.hydrate();

    const op = builder.createTask({ title: 'Written on a plane', date: '2026-12-01' });
    await client.commit(op);

    // The UI must reflect it immediately, and nothing may be lost.
    expect(client.replica.liveTasks()).toHaveLength(1);
    expect(await db.pendingCount()).toBe(1);
    expect(client.getState().status).toBe('offline');
    expect(server.stored).toHaveLength(0);
  });

  it('delivers queued work once the network returns', async () => {
    server.offline = true;
    const { client, db, builder } = makeClient(server, 'dev-a');
    await client.hydrate();

    await client.commit(builder.createTask({ title: 'Deferred', date: '2026-12-02' }));
    expect(await db.pendingCount()).toBe(1);

    server.offline = false;
    await client.syncOnce();

    expect(server.stored).toHaveLength(1);
    expect(await db.pendingCount()).toBe(0);
  });

  it('converges two clients through the server, preserving edits to different fields', async () => {
    const a = makeClient(server, 'alice');
    const b = makeClient(server, 'bob');
    await a.client.hydrate();
    await b.client.hydrate();

    const create = a.builder.createTask({ title: 'Base', date: '2026-12-03' });
    await a.client.commit(create);

    // Bob has never synced, so he pulls everything from sequence zero.
    await b.client.syncOnce();
    expect(b.replica.tasks.get(create.entityId)!.fields.title).toBe('Base');

    // Now they edit different fields while "offline" from each other.
    await a.client.commit(a.builder.updateTask(create.entityId, { title: 'Retitled' })!);
    await b.client.commit(b.builder.updateTask(create.entityId, { color: 'mango' })!);

    // Both pull the other's work.
    await a.client.syncOnce();
    await b.client.syncOnce();

    const fromA = a.replica.tasks.get(create.entityId)!.fields;
    const fromB = b.replica.tasks.get(create.entityId)!.fields;
    expect(fromA.title).toBe('Retitled');
    expect(fromA.color).toBe('mango');
    expect(fromB).toEqual(fromA);
  });

  it('agrees on the winner for concurrent edits to the same field', async () => {
    const a = makeClient(server, 'alice');
    const b = makeClient(server, 'bob');
    await a.client.hydrate();
    await b.client.hydrate();

    const create = a.builder.createTask({ title: 'Start', date: '2026-12-04' });
    await a.client.commit(create);
    await b.client.syncOnce();

    // Both titles are written from the same starting point.
    await a.client.commit(a.builder.updateTask(create.entityId, { title: 'From Alice' })!);
    await b.client.commit(b.builder.updateTask(create.entityId, { title: 'From Bob' })!);

    await a.client.syncOnce();
    await b.client.syncOnce();

    const winner = a.replica.tasks.get(create.entityId)!.fields.title;
    expect(['From Alice', 'From Bob']).toContain(winner);
    expect(b.replica.tasks.get(create.entityId)!.fields.title).toBe(winner);
  });

  it('is idempotent when the same op is pushed twice', async () => {
    const { client, db, builder } = makeClient(server, 'dev-a');
    await client.hydrate();

    const op = builder.createTask({ title: 'Once', date: '2026-12-05' });
    await client.commit(op);
    // Force a replay of the same op, as a retry would.
    await db.enqueue(op);
    await client.syncOnce();

    expect(server.stored).toHaveLength(1);
    expect(await db.pendingCount()).toBe(0);
    expect(client.replica.liveTasks()).toHaveLength(1);
  });

  it('pulls a deletion so the task disappears locally', async () => {
    const a = makeClient(server, 'alice');
    const b = makeClient(server, 'bob');
    await a.client.hydrate();
    await b.client.hydrate();

    const create = a.builder.createTask({ title: 'Doomed', date: '2026-12-06' });
    await a.client.commit(create);
    await b.client.syncOnce();
    expect(b.replica.liveTasks()).toHaveLength(1);

    await a.client.commit(a.builder.deleteTask(create.entityId, 1_700_000_000_000));
    await b.client.syncOnce();

    expect(b.replica.liveTasks()).toHaveLength(0);
  });

  it('resets its cursor when the server bumps its generation', async () => {
    const { client, builder } = makeClient(server, 'dev-a');
    await client.hydrate();
    await client.commit(builder.createTask({ title: 'Before', date: '2026-12-07' }));

    // Advance the cursor first so the reset is observable.
    expect(client.getState().sinceSeq).toBeGreaterThan(0);

    server.generation = 2;
    const ok = await client.syncOnce();

    expect(ok).toBe(true);
    // The client must go back to sequence zero rather than trust its old cursor;
    // the next round trip then pulls the whole log again.
    expect(client.getState().sinceSeq).toBe(0);
  });

  it('reports a helpful error when the token is rejected', async () => {
    const { client, builder } = makeClient(server, 'dev-a');
    await client.hydrate();

    server.sync = async () => {
      throw new Error('unauthorized: check your access token');
    };

    await client.commit(builder.createTask({ title: 'Rejected', date: '2026-12-08' }));

    const state = client.getState();
    expect(state.lastError).toContain('unauthorized');
    expect(state.status).toBe('offline');
    // The op must still be queued so it can be delivered after the token is fixed.
    expect(state.pendingCount).toBe(1);
    expect(server.stored).toHaveLength(0);
  });

  it('retains the local change and delivers it after a rejected request succeeds', async () => {
    const { client, builder } = makeClient(server, 'dev-a');
    await client.hydrate();

    const realSync = server.sync.bind(server);
    let rejectNext = true;
    server.sync = async (body) => {
      if (rejectNext) {
        rejectNext = false;
        throw new Error('unauthorized: check your access token');
      }
      return realSync(body);
    };

    const op = builder.createTask({ title: 'Eventually delivered', date: '2026-12-09' });
    await client.commit(op);
    expect(client.getState().pendingCount).toBe(1);

    // The token is fixed; the queued op must go through untouched.
    await client.flush();
    expect(server.stored).toHaveLength(1);
    expect(client.getState().pendingCount).toBe(0);
    expect(client.replica.liveTasks()).toHaveLength(1);
  });

  it('does not stay stuck on "syncing" when a transport is swapped mid-request', async () => {
    // Regression test for a stuck indicator. `syncOnce` coalesces onto an
    // in-flight request, so swapping the transport while the old one was waiting
    // meant the new transport was never used: `kick()` simply joined the old
    // promise, which belonged to the failing stub. The indicator sat on
    // "Syncing…" indefinitely.
    const db = new MemoryDb();
    const replica = new Replica();

    // A transport whose `wait` never resolves — standing in for a long-poll
    // against a server that is not there.
    const hanging = {
      sync: async () => {
        throw new Error('not configured');
      },
      wait: async () => new Promise<void>(() => {}),
    };

    const client = new SyncClient({
      transport: hanging,
      db: db as unknown as LocalDb,
      deviceId: 'dev-a',
      replica,
    });
    await client.hydrate();
    client.start();

    // Let the loop get into a request with the old transport.
    await new Promise((r) => setTimeout(r, 50));

    // Swap in a working transport, as the settings panel does.
    client.setTransport(server);

    // The status must settle rather than remaining "syncing" forever.
    let settled = false;
    for (let i = 0; i < 120; i++) {
      if (client.getState().status !== 'syncing') {
        settled = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(settled).toBe(true);
    expect(client.getState().status).not.toBe('syncing');

    // And the new transport is genuinely in use: a pushed op reaches the server.
    const builder = new OpBuilder('dev-a', new Hlc(Date.now() * 1024));
    await client.commit(builder.createTask({ title: 'Goes to the real server', date: '2026-12-31' }));
    expect(server.stored.length).toBeGreaterThan(0);

    client.stop();
  });

  it('recovers when a transport is installed after construction', async () => {
    // Regression test for the bug that made "paste your token" do nothing. The
    // app is built before any credentials exist, so the client starts with a
    // transport that always fails. Pasting a token saved it to storage but left
    // the running client pointed at that failing stub, so it stayed Offline until
    // the app was reloaded — and the UI said so, in a toast that read "Restart the
    // app to connect".
    const db = new MemoryDb();
    const replica = new Replica();
    const failing = {
      sync: async () => {
        throw new Error('not configured');
      },
      wait: async (_since: number, signal: AbortSignal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        }),
    };
    const client = new SyncClient({
      transport: failing,
      db: db as unknown as LocalDb,
      deviceId: 'dev-a',
      replica,
    });
    await client.hydrate();

    // With no credentials the client reports being offline, which is correct.
    await client.syncOnce();
    expect(client.getState().status).toBe('offline');

    // Now the user configures the connection.
    client.setTransport(server);
    const ok = await client.syncOnce();

    expect(ok).toBe(true);
    expect(client.getState().status).toBe('idle');
    expect(client.getState().lastError).toBeNull();
  });

  it('starts syncing as soon as a transport is installed, without a reload', async () => {
    // The stronger claim: not just that a manual sync works, but that installing
    // the transport starts the loop by itself.
    const db = new MemoryDb();
    const replica = new Replica();
    const client = new SyncClient({
      transport: {
        sync: async () => {
          throw new Error('not configured');
        },
        wait: async (_since: number, signal: AbortSignal) =>
          new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true });
          }),
      },
      db: db as unknown as LocalDb,
      deviceId: 'dev-a',
      replica,
    });
    await client.hydrate();

    // Something exists on the server already.
    server.stored.push({
      opId: 'preexisting',
      deviceId: 'other',
      entity: 'task',
      entityId: 'preexisting-task',
      ts: Date.now() * 1024,
      fields: {
        title: 'Already on the server', notes: '', completed: false,
        date: '2026-12-30', time: null, color: null, recurrence: null,
        sortOrder: 1024, deletedAt: null,
      },
    });

    client.setTransport(server);

    let arrived = false;
    for (let i = 0; i < 80; i++) {
      if (client.replica.tasks.has('preexisting-task')) {
        arrived = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    expect(arrived).toBe(true);
    client.stop();
  });

  it('hardResync refetches everything instead of losing it', async () => {
    // Regression test for a data-destroying bug: `resync` cleared the replica and
    // reset the *persisted* cursor but not the in-memory one, so the refetch asked
    // for ops after a cursor whose data had just been deleted. Everything
    // disappeared and never came back.
    const { client, builder } = makeClient(server, 'dev-a');
    await client.hydrate();

    const op = builder.createTask({ title: 'Must survive a resync', date: '2026-12-20' });
    await client.commit(op);
    expect(server.stored).toHaveLength(1);
    expect(client.replica.liveTasks()).toHaveLength(1);

    const ok = await client.hardResync();

    expect(ok).toBe(true);
    // The decisive assertion: the task is back, reconstructed from the server.
    expect(client.replica.liveTasks()).toHaveLength(1);
    expect(client.replica.tasks.get(op.entityId)?.fields.title).toBe('Must survive a resync');
    // And the cursor advanced past it rather than being left behind.
    expect(client.getState().sinceSeq).toBe(server.stored.length);
  });

  it('hardResync restarts the sync loop when it was running', async () => {
    // Regression test for a dead branch: `hardResync` called `stop()` and then
    // `if (this.running) this.start()`, which was always false because `stop()`
    // had just cleared the flag. The loop therefore never resumed, and the client
    // sat idle after a resync.
    const { client, builder } = makeClient(server, 'dev-a');
    await client.hydrate();

    client.start();
    await client.commit(builder.createTask({ title: 'Before', date: '2026-12-23' }));
    await client.syncOnce();

    const ok = await client.hardResync();
    expect(ok).toBe(true);

    // With the loop running again, a change made elsewhere must arrive without
    // the caller prompting. The fake transport's `wait` resolves promptly, so a
    // brief pause is enough for a poll cycle.
    server.stored.push({
      opId: 'external-1',
      deviceId: 'other',
      entity: 'task',
      entityId: 'external-task',
      ts: Date.now() * 1024,
      fields: {
        title: 'Arrived after resync', notes: '', completed: false,
        date: '2026-12-24', time: null, color: null, recurrence: null,
        sortOrder: 1024, deletedAt: null,
      },
    });

    let seen = false;
    for (let i = 0; i < 60; i++) {
      if (client.replica.tasks.has('external-task')) {
        seen = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(seen).toBe(true);
    client.stop();
  });

  it('hardResync resets the cursor in memory as well as on disk', async () => {
    const { client, db, builder } = makeClient(server, 'dev-a');
    await client.hydrate();
    await client.commit(builder.createTask({ title: 'One', date: '2026-12-21' }));
    await client.commit(builder.createTask({ title: 'Two', date: '2026-12-22' }));

    const before = client.getState().sinceSeq;
    expect(before).toBeGreaterThan(0);

    await client.hardResync();

    // The in-memory cursor must agree with the persisted one, or the next request
    // skips data. This is the exact inconsistency that caused the bug.
    const persisted = await db.getMeta<number>('sinceSeq');
    expect(client.getState().sinceSeq).toBe(persisted);
    expect(client.replica.liveTasks()).toHaveLength(2);
  });

  it('hardResync clears settings too, then restores them from the server', async () => {
    const { client, builder } = makeClient(server, 'dev-a');
    await client.hydrate();
    await client.commit(builder.updateSettings({ weekStartsOn: 0, colorMode: 'dark' })!);
    expect(client.replica.settings.weekStartsOn).toBe(0);

    await client.hardResync();

    // Settings come back from the log like everything else.
    expect(client.replica.settings.weekStartsOn).toBe(0);
    expect(client.replica.settings.colorMode).toBe('dark');
  });

  it('applies occurrence overrides for recurring tasks end to end', async () => {
    const { client, builder } = makeClient(server, 'dev-a');
    await client.hydrate();

    const create = builder.createTask({
      title: 'Standup',
      date: '2026-11-30',
      recurrence: { freq: 'weekly', interval: 1, byWeekday: [1], until: null },
    });
    await client.commit(create);
    await client.commit(builder.moveOccurrence(create.entityId, '2026-11-30', '2026-12-02'));

    const task = client.replica.tasks.get(create.entityId)!;
    expect(task.overrides['2026-11-30']?.movedTo).toBe('2026-12-02');
  });
});

describe('snapshot round trip', () => {
  it('has the shape the loader validates', () => {
    const snapshot: Snapshot = {
      ops: [],
      pending: [],
      sinceSeq: 12,
      deviceId: 'dev-a',
      settings: null,
      serverGeneration: 1,
      savedAt: Date.now(),
    };
    // The loader rejects anything without an ops array and a deviceId, so a
    // well-formed snapshot must carry both.
    const parsed = JSON.parse(JSON.stringify(snapshot)) as Snapshot;
    expect(Array.isArray(parsed.ops)).toBe(true);
    expect(typeof parsed.deviceId).toBe('string');
  });
});
