/**
 * Multi-device acceptance tests.
 *
 * This is the milestone M7 suite: the *real* server, over *real* HTTP, driven by
 * *real* `SyncClient` instances that persist to an in-memory stand-in for
 * IndexedDB. Nothing is stubbed except browser storage.
 *
 * The question these answer is the one that matters for a syncing app: if
 * several devices edit the same data while disconnected from each other, do they
 * all end up with exactly the same result, and is that result sensible? The unit
 * suites prove the merge *rules*; this proves the whole pipeline — clock, queue,
 * transport, acknowledgement, cursor — converges.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';

import {
  Hlc,
  OpBuilder,
  Replica,
  type Op,
  type SyncResponse,
} from '@minecal/shared';

import { SyncClient, type SyncTransport } from '../../packages/app/src/data/sync-client.ts';
import { buildServer } from '../../packages/server/src/index.ts';
import { Store } from '../../packages/server/src/store.ts';
import { loadConfig } from '../../packages/server/src/config.ts';

const TOKEN = 'acceptance-test-token-long-enough';

/**
 * In-memory stand-in for IndexedDB, matching the `LocalDb` surface.
 *
 * The app's real store is IndexedDB-backed, which does not exist in Node. The
 * shape is identical, so the client's persistence path is exercised for real —
 * only the storage engine is substituted.
 */
class MemoryDb {
  ops = new Map<string, Op & { seq?: number }>();
  queued = new Map<string, Op & { queuedAt: number }>();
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
    for (const [id, op] of this.ops) if ((op.seq ?? 0) <= seq) (this.ops.delete(id), n++);
    return n;
  }
  async countOps(): Promise<number> {
    return this.ops.size;
  }
  async enqueue(op: Op): Promise<void> {
    this.queued.set(op.opId, { ...op, queuedAt: ++this.clock });
  }
  async enqueueMany(ops: Op[]): Promise<void> {
    for (const op of ops) await this.enqueue(op);
  }
  async pending(): Promise<Op[]> {
    return [...this.queued.values()].sort((a, b) => a.queuedAt - b.queuedAt);
  }
  async dequeue(ids: string[]): Promise<void> {
    for (const id of ids) this.queued.delete(id);
  }
  async pendingCount(): Promise<number> {
    return this.queued.size;
  }
  async getMeta<T>(key: string): Promise<T | null> {
    return (this.meta.get(key) as T) ?? null;
  }
  async setMeta<T>(key: string, value: T): Promise<void> {
    this.meta.set(key, value);
  }
  async clear(): Promise<void> {
    this.ops.clear();
    this.queued.clear();
    this.meta.clear();
  }
  close(): void {}
}

/** A transport that talks to the real server over a real socket. */
class LiveTransport implements SyncTransport {
  private readonly base: string;
  private readonly token: string;
  /** When true, every call fails — simulating a device with no network. */
  offline: boolean;

  constructor(base: string, token: string, offline = false) {
    this.base = base;
    this.token = token;
    this.offline = offline;
  }

  async sync(body: { deviceId: string; sinceSeq: number; ops: Op[] }): Promise<SyncResponse> {
    if (this.offline) throw new Error('offline');
    const res = await fetch(`${this.base}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as SyncResponse;
  }

  async wait(since: number, signal: AbortSignal): Promise<void> {
    if (this.offline) throw new Error('offline');
    const res = await fetch(`${this.base}/api/wait?since=${since}`, {
      headers: { authorization: `Bearer ${this.token}` },
      signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  }
}

/** One simulated device: a client, its store, and its op builder. */
interface Device {
  name: string;
  client: SyncClient;
  db: MemoryDb;
  transport: LiveTransport;
  builder: OpBuilder;
}

/**
 * Each test gets its own server and its own database.
 *
 * Sharing one server across tests would make every assertion depend on what ran
 * before it — the op counts in particular would be meaningless. A fresh instance
 * per test costs a few milliseconds and makes each one independent.
 */
async function startServer(): Promise<{ app: Awaited<ReturnType<typeof buildServer>>; base: string }> {
  const store = new Store(':memory:');
  const instance = buildServer({
    config: {
      ...loadConfig({}),
      token: TOKEN,
      dbPath: ':memory:',
      port: 0,
      logLevel: 'silent',
      staticDir: null,
      // A short poll so the long-poll endpoint cannot hold a test open.
      pollTimeoutSeconds: 0.2,
    },
    store,
  });
  await instance.listen({ host: '127.0.0.1', port: 0 });
  const address = instance.server.address() as AddressInfo;
  return { app: instance, base: `http://127.0.0.1:${address.port}` };
}

let app: Awaited<ReturnType<typeof buildServer>>;
let base: string;

beforeEach(async () => {
  const started = await startServer();
  app = started.app;
  base = started.base;
});

afterEach(async () => {
  await app.close();
});

/** Create and hydrate a device pointing at the live server. */
async function makeDevice(name: string): Promise<Device> {
  const db = new MemoryDb();
  const replica = new Replica();
  const transport = new LiveTransport(base, TOKEN);
  const client = new SyncClient({
    transport,
    db: db as never,
    deviceId: name,
    replica,
  });
  await client.hydrate();
  return { name, client, db, transport, builder: client.ops };
}

/** Wait until a condition holds, polling briefly. */
async function until(
  label: string,
  predicate: () => boolean,
  timeoutMs = 8000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

/** Compare two replicas' live tasks, which is what convergence means here. */
function snapshot(replica: Replica): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [id, task] of replica.tasks) {
    out[id] = { ...task.fields };
  }
  // Task ids are randomly generated per run, so compare sorted by id for a
  // stable comparison.
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

describe('three devices converging through the real server', () => {
  it('replicates a task created on one device to the others', async () => {
    const a = await makeDevice('dev-a');
    const b = await makeDevice('dev-b');
    const c = await makeDevice('dev-c');

    const create = a.builder.createTask({ title: 'Shared task', date: '2026-12-01' });
    await a.client.commit(create);

    // B and C pull.
    await b.client.syncOnce();
    await c.client.syncOnce();

    for (const device of [b, c]) {
      expect(device.client.replica.tasks.get(create.entityId)?.fields.title).toBe('Shared task');
    }
  });

  it('merges concurrent edits to different fields from three devices', async () => {
    const a = await makeDevice('multi-a');
    const b = await makeDevice('multi-b');
    const c = await makeDevice('multi-c');

    const create = a.builder.createTask({ title: 'Base', date: '2026-12-02' });
    await a.client.commit(create);
    await b.client.syncOnce();
    await c.client.syncOnce();

    // Each device edits a different field, all while able to talk to the server,
    // but without seeing the others' edits first.
    await a.client.commit(a.builder.updateTask(create.entityId, { title: 'Renamed' })!);
    await b.client.commit(b.builder.updateTask(create.entityId, { color: 'lilac' })!);
    await c.client.commit(c.builder.updateTask(create.entityId, { notes: 'a note' })!);

    // Everyone catches up.
    for (const device of [a, b, c]) {
      await device.client.syncOnce();
      await device.client.syncOnce();
    }

    const fromA = a.client.replica.tasks.get(create.entityId)!.fields;
    const fromB = b.client.replica.tasks.get(create.entityId)!.fields;
    const fromC = c.client.replica.tasks.get(create.entityId)!.fields;

    // No edit may be lost: all three fields survive on every device.
    expect(fromA.title).toBe('Renamed');
    expect(fromA.color).toBe('lilac');
    expect(fromA.notes).toBe('a note');
    expect(fromB).toEqual(fromA);
    expect(fromC).toEqual(fromA);
  });

  it('converges when three devices edit the SAME field, without losing agreement', async () => {
    const a = await makeDevice('same-a');
    const b = await makeDevice('same-b');
    const c = await makeDevice('same-c');

    const create = a.builder.createTask({ title: 'Base', date: '2026-12-03' });
    await a.client.commit(create);
    await b.client.syncOnce();
    await c.client.syncOnce();

    await a.client.commit(a.builder.updateTask(create.entityId, { title: 'Alpha' })!);
    await b.client.commit(b.builder.updateTask(create.entityId, { title: 'Beta' })!);
    await c.client.commit(c.builder.updateTask(create.entityId, { title: 'Gamma' })!);

    for (const device of [a, b, c]) {
      await device.client.syncOnce();
      await device.client.syncOnce();
    }

    const titles = [a, b, c].map(
      (d) => d.client.replica.tasks.get(create.entityId)!.fields.title,
    );
    // Exactly one winner, identical everywhere. Which one is not important;
    // agreement is.
    expect(new Set(titles).size).toBe(1);
    expect(['Alpha', 'Beta', 'Gamma']).toContain(titles[0]);
  });

  it('keeps a fully offline device usable and converges once it reconnects', async () => {
    const online = await makeDevice('off-online');
    const offline = await makeDevice('off-offline');

    // A shared starting point both devices know about.
    const shared = online.builder.createTask({ title: 'Shared', date: '2026-12-04' });
    await online.client.commit(shared);
    await offline.client.syncOnce();

    // The offline device loses its network.
    offline.transport.offline = true;

    const offlineTask = offline.builder.createTask({ title: 'Written offline', date: '2026-12-05' });
    await offline.client.commit(offlineTask);

    // It must still work locally, with the change queued.
    expect(offline.client.replica.tasks.get(offlineTask.entityId)?.fields.title).toBe(
      'Written offline',
    );
    expect(offline.client.getState().pendingCount).toBe(1);

    // Meanwhile the online device keeps working.
    await online.client.commit(online.builder.updateTask(shared.entityId, { color: 'mango' })!);

    // The network returns.
    offline.transport.offline = false;
    await offline.client.flush();
    await offline.client.syncOnce();

    await online.client.syncOnce();
    await online.client.syncOnce();

    // Both must now agree completely.
    expect(snapshot(offline.client.replica)).toEqual(snapshot(online.client.replica));
    expect(offline.client.getState().pendingCount).toBe(0);
  });

  it('propagates a deletion so the task is gone everywhere', async () => {
    const a = await makeDevice('del-a');
    const b = await makeDevice('del-b');
    const c = await makeDevice('del-c');

    const create = a.builder.createTask({ title: 'Delete me', date: '2026-12-06' });
    await a.client.commit(create);
    await b.client.syncOnce();
    await c.client.syncOnce();
    expect(b.client.replica.liveTasks()).toHaveLength(1);

    await a.client.commit(a.builder.deleteTask(create.entityId, 1_700_000_000_000));
    await b.client.syncOnce();
    await b.client.syncOnce();
    await c.client.syncOnce();
    await c.client.syncOnce();

    expect(b.client.replica.liveTasks()).toHaveLength(0);
    expect(c.client.replica.liveTasks()).toHaveLength(0);
    expect(snapshot(b.client.replica)).toEqual(snapshot(c.client.replica));
  });

  it('converges on a recurring task whose occurrence was dragged on one device', async () => {
    const a = await makeDevice('rec-a');
    const b = await makeDevice('rec-b');

    const create = a.builder.createTask({
      title: 'Weekly review',
      date: '2026-11-30',
      time: '17:00',
      recurrence: { freq: 'weekly', interval: 1, byWeekday: [1], until: null },
    });
    await a.client.commit(create);
    await b.client.syncOnce();

    // Device A drags the occurrence to Wednesday; device B ticks it on Monday.
    await a.client.commit(
      a.builder.moveOccurrence(create.entityId, '2026-11-30', '2026-12-02'),
    );
    await b.client.commit(b.builder.completeOccurrence(create.entityId, '2026-11-30', true));

    for (const device of [a, b]) {
      await device.client.syncOnce();
      await device.client.syncOnce();
    }

    const fromA = a.client.replica.tasks.get(create.entityId)!;
    const fromB = b.client.replica.tasks.get(create.entityId)!;

    // Both replicas must agree on the merged override. Only one of the two
    // concurrent writes survives (whole-object LWW), and it is the same one on
    // both devices.
    expect(fromA.overrides['2026-11-30']).toEqual(fromB.overrides['2026-11-30']);
    expect(fromA.overrideClocks['2026-11-30']).toBe(fromB.overrideClocks['2026-11-30']);
  });

  it('replicates subtask changes including the starred state', async () => {
    const a = await makeDevice('sub-a');
    const b = await makeDevice('sub-b');

    const task = a.builder.createTask({ title: 'With checklist', date: '2026-12-07' });
    await a.client.commit(task);

    const sub = a.builder.appendSubtask(task.entityId, []);
    await a.client.commit(sub);
    await a.client.commit(a.builder.updateSubtask(sub.entityId, { title: 'First item' })!);
    await a.client.commit(a.builder.updateSubtask(sub.entityId, { starred: true })!);

    await b.client.syncOnce();
    await b.client.syncOnce();

    const subs = b.client.replica.subtasksOf(task.entityId);
    expect(subs).toHaveLength(1);
    expect(subs[0]!.fields.title).toBe('First item');
    expect(subs[0]!.fields.starred).toBe(true);
  });

  it('syncs a settings change between devices, since settings follow the user', async () => {
    const a = await makeDevice('set-a');
    const b = await makeDevice('set-b');

    await a.client.commit(a.builder.updateSettings({ weekStartsOn: 0, colorMode: 'dark' })!);
    await b.client.syncOnce();

    expect(b.client.replica.settings.weekStartsOn).toBe(0);
    expect(b.client.replica.settings.colorMode).toBe('dark');
  });

  it('survives many concurrent edits across devices without divergence', async () => {
    const devices = await Promise.all([
      makeDevice('busy-1'),
      makeDevice('busy-2'),
      makeDevice('busy-3'),
    ]);

    // Seed one task per device, plus a shared one everybody edits.
    const shared = devices[0]!.builder.createTask({ title: 'Contended', date: '2026-12-08' });
    await devices[0]!.client.commit(shared);
    for (const d of devices.slice(1)) await d.client.syncOnce();

    // Each device fires a burst of edits, mixing field and record writes.
    for (let i = 0; i < devices.length; i++) {
      const d = devices[i]!;
      const ops: Op[] = [];
      for (let n = 0; n < 8; n++) {
        ops.push(d.builder.createTask({ title: `dev${i}-task${n}`, date: '2026-12-09' }));
      }
      ops.push(d.builder.updateTask(shared.entityId, { notes: `note from ${d.name}` })!);
      ops.push(d.builder.updateTask(shared.entityId, { sortOrder: 100 + i })!);
      await d.client.commitAll(ops);
    }

    // Let everyone drain and exchange repeatedly until stable.
    for (let round = 0; round < 4; round++) {
      await Promise.all(devices.map((d) => d.client.syncOnce()));
    }
    await until(
      'all queues drain',
      () => devices.every((d) => d.client.getState().pendingCount === 0),
    );

    const first = snapshot(devices[0]!.client.replica);
    for (const d of devices.slice(1)) {
      expect(snapshot(d.client.replica)).toEqual(first);
    }

    // Every task must have survived: 3 devices x 8 tasks, plus the shared one.
    expect(Object.keys(first)).toHaveLength(25);
  });

  it('is idempotent under a duplicated push, which a flaky network causes', async () => {
    const a = await makeDevice('dup-a');

    const create = a.builder.createTask({ title: 'Exactly once', date: '2026-12-10' });
    await a.client.commit(create);

    // Push the same op again directly, as a retry after an ambiguous failure.
    await a.transport.sync({ deviceId: a.name, sinceSeq: 0, ops: [create] });

    const health = await fetch(`${base}/api/health`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    }).then((r) => r.json() as Promise<{ ops: number }>);

    expect(health.ops).toBe(1);
    expect(a.client.replica.liveTasks()).toHaveLength(1);
  });

  it('rejects an unauthenticated client, and the device keeps its data queued', async () => {
    const db = new MemoryDb();
    const replica = new Replica();
    const badTransport = new LiveTransport(base, 'wrong-token');
    const client = new SyncClient({ transport: badTransport, db: db as never, deviceId: 'bad', replica });
    await client.hydrate();

    const builder = new OpBuilder('bad', new Hlc(Date.now() * 1024));
    await client.commit(builder.createTask({ title: 'Rejected', date: '2026-12-11' }));

    expect(client.getState().lastError).toContain('401');
    expect(client.getState().pendingCount).toBe(1);
    // Crucially, the user's data is still there and still usable.
    expect(client.replica.liveTasks()).toHaveLength(1);
  });
});
