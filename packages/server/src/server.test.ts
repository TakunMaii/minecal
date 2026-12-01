/**
 * Server tests.
 *
 * These exercise the sync endpoint end to end against an in-memory database:
 * authentication, push/pull in a single round trip, idempotent retries, and
 * convergence between two simulated devices that never talk to each other
 * directly. That last one is the property the whole design exists to provide.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';

import { Hlc } from '@minecal/shared';
import { OpBuilder } from '@minecal/shared';
import { Replica } from '@minecal/shared';
import type { Op, SyncResponse } from '@minecal/shared';

import { buildServer } from './index.ts';
import { Store } from './store.ts';
import { loadConfig, type Config } from './config.ts';
import { safeEqual, bearerFrom, authorize } from './auth.ts';

const TOKEN = 'test-token-that-is-long-enough';

function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    ...loadConfig({}),
    token: TOKEN,
    dbPath: ':memory:',
    port: 0,
    logLevel: 'silent',
    staticDir: null,
    ...overrides,
  };
}

let app: FastifyInstance;
let store: Store;

beforeEach(async () => {
  store = new Store(':memory:');
  app = buildServer({ config: testConfig(), store });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  // The test created this store, so the test closes it.
  try {
    store.close();
  } catch {
    // Already closed by an earlier assertion path; nothing to do.
  }
});

/** POST an authenticated sync request. */
async function sync(payload: unknown, token = TOKEN) {
  return app.inject({
    method: 'POST',
    url: '/api/sync',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    payload: payload as object,
  });
}

/** Build a device with its own clock. */
function device(id: string, wall = 1_000_000) {
  return new OpBuilder(id, new Hlc(wall * 1024));
}

// ---------------------------------------------------------------------------
// auth
// ---------------------------------------------------------------------------

describe('authentication', () => {
  it('compares tokens in constant time and rejects different lengths', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });

  it('parses bearer headers', () => {
    expect(bearerFrom('Bearer abc123')).toBe('abc123');
    expect(bearerFrom('bearer abc123')).toBe('abc123');
    expect(bearerFrom('  Bearer   abc123  ')).toBe('abc123');
    expect(bearerFrom('Basic abc123')).toBeNull();
    expect(bearerFrom(undefined)).toBeNull();
  });

  it('reports a missing credential distinctly from a wrong one', () => {
    expect(authorize(undefined, undefined, TOKEN)).toBe('missing credentials');
    expect(authorize('Bearer wrong', undefined, TOKEN)).toBe('invalid credentials');
    expect(authorize(`Bearer ${TOKEN}`, undefined, TOKEN)).toBeNull();
  });

  it('accepts a token supplied as a query parameter, for the long-poll', () => {
    expect(authorize(undefined, TOKEN, TOKEN)).toBeNull();
  });

  it('rejects an unauthenticated sync request', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/sync',
      payload: { deviceId: 'd1', sinceSeq: 0, ops: [] },
    });
    expect(res.statusCode).toBe(401);
  });

  it('rejects a wrong token', async () => {
    const res = await sync({ deviceId: 'd1', sinceSeq: 0, ops: [] }, 'not-the-token');
    expect(res.statusCode).toBe(401);
  });

  it('leaves the health check open', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, service: 'minecal' });
  });
});

// ---------------------------------------------------------------------------
// push / pull
// ---------------------------------------------------------------------------

describe('sync endpoint', () => {
  it('stores pushed ops and returns them to another device', async () => {
    const dev = device('dev-a');
    const create = dev.createTask({ title: 'Buy milk', date: '2026-11-30' });

    const push = await sync({ deviceId: 'dev-a', sinceSeq: 0, ops: [create] });
    expect(push.statusCode).toBe(200);

    const body = push.json() as SyncResponse;
    expect(body.acked).toContain(create.opId);
    expect(body.lastSeq).toBeGreaterThan(0);
    expect(body.ops.map((o) => o.opId)).toContain(create.opId);
    expect(body.generation).toBe(1);
    expect(typeof body.serverTime).toBe('number');
  });

  it('returns only ops newer than sinceSeq', async () => {
    const dev = device('dev-a');
    const first = dev.createTask({ title: 'First' });

    const r1 = await sync({ deviceId: 'dev-a', sinceSeq: 0, ops: [first] });
    const seq1 = (r1.json() as SyncResponse).lastSeq;

    const second = dev.createTask({ title: 'Second' });
    const r2 = await sync({ deviceId: 'dev-a', sinceSeq: seq1, ops: [second] });
    const body2 = r2.json() as SyncResponse;

    // The client already had the first op, so only the new one comes back.
    expect(body2.ops).toHaveLength(1);
    expect(body2.ops[0]!.fields.title).toBe('Second');
  });

  it('is idempotent: replaying the same op does not duplicate it', async () => {
    const dev = device('dev-a');
    const create = dev.createTask({ title: 'Once only' });

    const first = await sync({ deviceId: 'dev-a', sinceSeq: 0, ops: [create] });
    expect((first.json() as SyncResponse).ops).toHaveLength(1);

    const replay = await sync({ deviceId: 'dev-a', sinceSeq: 0, ops: [create] });
    const body = replay.json() as SyncResponse;

    expect(body.acked).toContain(create.opId);
    expect(body.ops).toHaveLength(1);
    expect(store.count()).toBe(1);
  });

  it('acks an op that was already stored by an earlier attempt', async () => {
    const dev = device('dev-a');
    const create = dev.createTask({ title: 'Retry me' });

    await sync({ deviceId: 'dev-a', sinceSeq: 0, ops: [create] });
    const retry = await sync({ deviceId: 'dev-a', sinceSeq: 0, ops: [create] });
    expect((retry.json() as SyncResponse).acked).toContain(create.opId);
  });

  it('lists each acknowledged op exactly once', async () => {
    // An op that is both newly stored and already present must not appear twice
    // in `acked`; a duplicate would be ambiguous to a client draining its queue.
    const dev = device('dev-a');
    const first = dev.createTask({ title: 'One' });
    const second = dev.createTask({ title: 'Two' });

    // Store the first op, then send both: one is a duplicate, one is new.
    await sync({ deviceId: 'dev-a', sinceSeq: 0, ops: [first] });
    const res = await sync({ deviceId: 'dev-a', sinceSeq: 0, ops: [first, second] });
    const { acked } = res.json() as SyncResponse;

    expect(acked).toHaveLength(2);
    expect(new Set(acked).size).toBe(2);
    expect(acked).toContain(first.opId);
    expect(acked).toContain(second.opId);
  });

  it('rejects malformed ops without failing the whole batch', async () => {
    const dev = device('dev-a');
    const good = dev.createTask({ title: 'Valid' });
    const bad = { opId: 'x', deviceId: '', entity: 'task', entityId: 'y', ts: 1, fields: {} };

    const res = await sync({ deviceId: 'dev-a', sinceSeq: 0, ops: [bad, good] });
    const body = res.json() as SyncResponse;

    expect(res.statusCode).toBe(200);
    expect(body.acked).toContain(good.opId);
    expect(body.acked).not.toContain('x');
    expect(store.count()).toBe(1);
  });

  it('validates the request envelope', async () => {
    const noDevice = await sync({ sinceSeq: 0, ops: [] });
    expect(noDevice.statusCode).toBe(400);

    const notObject = await sync('nonsense');
    expect(notObject.statusCode).toBe(400);
  });

  it('caps a runaway batch', async () => {
    const ops = Array.from({ length: 5_001 }, (_, i) => ({
      opId: `op-${i}`, deviceId: 'd', entity: 'task', entityId: `t-${i}`, ts: i + 1, fields: { title: 'x' },
    }));
    const res = await sync({ deviceId: 'd', sinceSeq: 0, ops });
    expect(res.statusCode).toBe(413);
  });

  it('tracks devices and reports stats', async () => {
    const dev = device('dev-a');
    await sync({ deviceId: 'dev-a', sinceSeq: 0, ops: [dev.createTask({ title: 'A' })] });
    await sync({ deviceId: 'dev-b', sinceSeq: 0, ops: [] });

    const devices = (await app.inject({
      method: 'GET', url: '/api/devices',
      headers: { authorization: `Bearer ${TOKEN}` },
    })).json() as { devices: { deviceId: string }[] };
    expect(devices.devices.map((d) => d.deviceId).sort()).toEqual(['dev-a', 'dev-b']);

    const stats = (await app.inject({
      method: 'GET', url: '/api/stats',
      headers: { authorization: `Bearer ${TOKEN}` },
    })).json() as { ops: number; devices: number };
    expect(stats.ops).toBe(1);
    expect(stats.devices).toBe(2);
  });

  it('serves 404 for unknown API routes and requires auth', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/nope' });
    expect(res.statusCode).toBe(401);

    const authed = await app.inject({
      method: 'GET', url: '/api/nope',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(authed.statusCode).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// convergence through the server
// ---------------------------------------------------------------------------

describe('two devices converging through the server', () => {
  it('replicates edits made independently on each device', async () => {
    const alice = device('alice', 5_000_000);
    const bob = device('bob', 5_000_000);

    const aliceReplica = new Replica();
    const bobReplica = new Replica();

    // Alice creates a task and pushes it.
    const create = alice.createTask({ title: 'Draft proposal', date: '2026-12-01' });
    aliceReplica.apply(create);
    const r1 = await sync({ deviceId: 'alice', sinceSeq: 0, ops: [create] });
    const aliceSeq = (r1.json() as SyncResponse).lastSeq;

    // Bob syncs from scratch and receives it.
    const r2 = await sync({ deviceId: 'bob', sinceSeq: 0, ops: [] });
    const bobBody = r2.json() as SyncResponse;
    bobReplica.applyAll(bobBody.ops);
    expect(bobReplica.tasks.get(create.entityId)!.fields.title).toBe('Draft proposal');

    // Both edit different fields, offline from each other.
    const aliceEdit = alice.updateTask(create.entityId, { title: 'Proposal v2' })!;
    const bobEdit = bob.updateTask(create.entityId, { color: 'cornflower' })!;

    // They push in either order; the server just appends.
    await sync({ deviceId: 'bob', sinceSeq: bobBody.lastSeq, ops: [bobEdit] });
    await sync({ deviceId: 'alice', sinceSeq: aliceSeq, ops: [aliceEdit] });

    // Each now pulls everything it has not seen.
    const aliceFinal = (await sync({ deviceId: 'alice', sinceSeq: aliceSeq, ops: [] })).json() as SyncResponse;
    const bobFinal = (await sync({ deviceId: 'bob', sinceSeq: bobBody.lastSeq, ops: [] })).json() as SyncResponse;

    aliceReplica.applyAll(aliceFinal.ops);
    bobReplica.applyAll(bobFinal.ops);

    const fromAlice = aliceReplica.tasks.get(create.entityId)!.fields;
    const fromBob = bobReplica.tasks.get(create.entityId)!.fields;

    // Both edits survive, and both replicas agree.
    expect(fromAlice.title).toBe('Proposal v2');
    expect(fromAlice.color).toBe('cornflower');
    expect(fromBob).toEqual(fromAlice);
  });

  it('agrees on the winner when both devices edit the same field', async () => {
    const alice = device('alice', 8_000_000);
    const bob = device('bob', 8_000_000);
    const aliceReplica = new Replica();
    const bobReplica = new Replica();

    const create = alice.createTask({ title: 'Base', date: '2026-12-02' });
    aliceReplica.apply(create);
    await sync({ deviceId: 'alice', sinceSeq: 0, ops: [create] });

    const bobPull = (await sync({ deviceId: 'bob', sinceSeq: 0, ops: [] })).json() as SyncResponse;
    bobReplica.applyAll(bobPull.ops);

    const aliceEdit = alice.updateTask(create.entityId, { title: 'Alpha' })!;
    const bobEdit = bob.updateTask(create.entityId, { title: 'Beta' })!;

    await sync({ deviceId: 'alice', sinceSeq: bobPull.lastSeq, ops: [aliceEdit] });
    await sync({ deviceId: 'bob', sinceSeq: bobPull.lastSeq, ops: [bobEdit] });

    const a = (await sync({ deviceId: 'alice', sinceSeq: bobPull.lastSeq, ops: [] })).json() as SyncResponse;
    const b = (await sync({ deviceId: 'bob', sinceSeq: bobPull.lastSeq, ops: [] })).json() as SyncResponse;
    aliceReplica.applyAll(a.ops);
    bobReplica.applyAll(b.ops);

    const winner = aliceReplica.tasks.get(create.entityId)!.fields.title;
    expect(['Alpha', 'Beta']).toContain(winner);
    expect(bobReplica.tasks.get(create.entityId)!.fields.title).toBe(winner);
  });

  it('propagates a soft delete so the task disappears on both devices', async () => {
    const alice = device('alice', 3_000_000);
    const replica = new Replica();

    const create = alice.createTask({ title: 'Temporary', date: '2026-12-03' });
    replica.apply(create);
    await sync({ deviceId: 'alice', sinceSeq: 0, ops: [create] });

    const del = alice.deleteTask(create.entityId, 1_700_000_000_000);
    replica.apply(del);
    await sync({ deviceId: 'alice', sinceSeq: 0, ops: [del] });

    // A fresh device syncing from zero must see the task as deleted.
    const fresh = new Replica();
    const pull = (await sync({ deviceId: 'fresh', sinceSeq: 0, ops: [] })).json() as SyncResponse;
    fresh.applyAll(pull.ops);

    expect(fresh.liveTasks()).toHaveLength(0);
    expect(fresh.tasks.get(create.entityId)!.fields.deletedAt).toBe(1_700_000_000_000);
  });
});

// ---------------------------------------------------------------------------
// long poll
// ---------------------------------------------------------------------------

describe('long poll', () => {
  it('returns immediately when there is already something new', async () => {
    const dev = device('dev-a');
    await sync({ deviceId: 'dev-a', sinceSeq: 0, ops: [dev.createTask({ title: 'Now' })] });

    const res = await app.inject({
      method: 'GET', url: '/api/wait?since=0',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const body = res.json() as { changed: boolean; lastSeq: number };
    expect(body.changed).toBe(true);
    expect(body.lastSeq).toBeGreaterThan(0);
  });

  it('times out when nothing changes', async () => {
    const fast = buildServer({ config: testConfig({ pollTimeoutSeconds: 0.4 }), store });
    await fast.ready();
    const res = await fast.inject({
      method: 'GET', url: '/api/wait?since=999',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const body = res.json() as { changed: boolean };
    expect(body.changed).toBe(false);
    await fast.close();
  });
});

// ---------------------------------------------------------------------------
// compaction
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// sequence regression
// ---------------------------------------------------------------------------

describe('detecting a log that went backwards', () => {
  /** An op with a unique id, for building a log quickly. */
  function op(id: string) {
    return {
      opId: id,
      deviceId: 'dev-a',
      entity: 'task' as const,
      entityId: `task-${id}`,
      ts: 1000 + Number(id.replace(/\D/g, '') || 0),
      fields: { title: id },
    };
  }

  it('bumps the generation when sequence numbers restart', () => {
    // Regression test for a silent divergence. If the ops table is dropped and
    // recreated — or an older backup is restored — new ops land at low sequence
    // numbers while a client's cursor is still high. The client then asks for
    // "ops after N", receives nothing, and believes it is up to date. Measured
    // before the fix: three ops became permanently invisible to that client,
    // because nothing ever told it to refetch.
    const store = new Store(':memory:');
    for (let i = 1; i <= 10; i++) store.append([op(`p${i}`)]);
    expect(store.lastSeq()).toBe(10);
    const generationBefore = store.generation();

    // Exactly what an operator restoring a database or recreating the table does.
    store.db.exec('DROP TABLE ops');
    store.db.exec(`
      CREATE TABLE ops (
        seq         INTEGER PRIMARY KEY AUTOINCREMENT,
        op_id       TEXT    NOT NULL UNIQUE,
        device_id   TEXT    NOT NULL,
        entity      TEXT    NOT NULL,
        entity_id   TEXT    NOT NULL,
        ts          INTEGER NOT NULL,
        fields      TEXT    NOT NULL,
        received_at INTEGER NOT NULL
      )
    `);

    for (let i = 1; i <= 3; i++) store.append([op(`q${i}`)]);

    expect(store.lastSeq()).toBe(3);
    // The decisive assertion: clients are now told their cursors are invalid.
    expect(store.generation()).toBe(generationBefore + 1);
  });

  it('does not bump the generation during ordinary growth', () => {
    // The guard must not fire on the normal path, or every append would force
    // every client to refetch from zero.
    const store = new Store(':memory:');
    const before = store.generation();
    for (let i = 1; i <= 50; i++) store.append([op(`n${i}`)]);
    expect(store.generation()).toBe(before);
  });

  it('bumps when the newest ops are deleted, which is the safe direction', () => {
    // Deleting the newest rows lowers MAX(seq), and the guard fires. That is
    // deliberate: it is over-cautious rather than wrong. A refetch from zero
    // costs bandwidth, while failing to notice a shortened log costs data — the
    // asymmetry decides which way to err.
    //
    // Note that ordinary *compaction* cannot trigger this, because it deletes
    // from the beginning and so leaves MAX(seq) untouched. Only an operator
    // action that truncates the tail reaches here.
    const store = new Store(':memory:');
    for (let i = 1; i <= 10; i++) store.append([op(`d${i}`)]);
    const before = store.generation();

    store.db.exec('DELETE FROM ops WHERE seq > 6');
    expect(store.lastSeq()).toBe(6);

    // The guard lives on the read path, because a truncated tail produces no
    // subsequent append to notice it. A client's pull is what triggers detection.
    const surviving = store.since(0, 100);
    expect(store.generation()).toBe(before + 1);

    // And a client honouring the bump still receives every op that survives.
    expect(surviving).toHaveLength(6);
  });

  it('never bumps during ordinary growth, reads, or compaction', () => {
    // The guard must be silent on every normal path. A spurious bump would force
    // every connected client to discard its cursor and refetch the entire log —
    // expensive, and invisible without this test.
    const store = new Store(':memory:');
    store.ackDevice('dev-a', 0);
    for (let i = 1; i <= 200; i++) store.append([op(`n${i}`)]);
    expect(store.generation()).toBe(1);

    for (let i = 0; i < 50; i++) store.since(0, 100);
    expect(store.generation()).toBe(1);

    // Compaction deletes from the *front*, so MAX(seq) is untouched and no
    // cursor becomes ambiguous.
    store.ackDevice('dev-a', 200);
    expect(store.maybeCompact(50)).toBeGreaterThan(0);
    expect(store.generation()).toBe(1);

    store.since(0, 100);
    expect(store.generation()).toBe(1);
  });

  it('remembers the high-water mark across a restart', () => {
    // Without persistence the guard would forget, and would either miss a
    // regression after a restart or bump on every restart.
    const dir = mkdtempSync(join(tmpdir(), 'minecal-hw-'));
    const path = join(dir, 'minecal.db');
    try {
      const first = new Store(path);
      for (let i = 1; i <= 10; i++) first.append([op(`w${i}`)]);
      expect(first.generation()).toBe(1);
      first.close();

      const second = new Store(path);
      // Reopening is not a regression.
      expect(second.generation()).toBe(1);
      // Nor is appending after a restart, which continues from seq 11.
      for (let i = 11; i <= 13; i++) second.append([op(`w${i}`)]);
      expect(second.generation()).toBe(1);
      second.since(0, 100);
      expect(second.generation()).toBe(1);
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a client able to recover after a regression', () => {
    // End to end at the store level: after the regression is detected, a client
    // that refetches from zero receives everything that exists.
    const store = new Store(':memory:');
    for (let i = 1; i <= 10; i++) store.append([op(`r${i}`)]);
    store.db.exec('DROP TABLE ops');
    store.db.exec(`
      CREATE TABLE ops (
        seq         INTEGER PRIMARY KEY AUTOINCREMENT,
        op_id       TEXT    NOT NULL UNIQUE,
        device_id   TEXT    NOT NULL,
        entity      TEXT    NOT NULL,
        entity_id   TEXT    NOT NULL,
        ts          INTEGER NOT NULL,
        fields      TEXT    NOT NULL,
        received_at INTEGER NOT NULL
      )
    `);
    for (let i = 1; i <= 3; i++) store.append([op(`s${i}`)]);

    // A client that honours the generation bump asks from zero and gets it all.
    const all = store.since(0, 100);
    expect(all).toHaveLength(3);
    expect(all.map((o) => o.opId)).toEqual(['s1', 's2', 's3']);
  });
});

describe('log compaction', () => {
  it('never deletes ops a device has not acknowledged', () => {
    const dev = device('dev-a');
    for (let i = 0; i < 10; i++) store.append([dev.createTask({ title: `t${i}` })]);
    expect(store.count()).toBe(10);

    // No devices registered yet, so nothing may be removed.
    expect(store.maybeCompact(5)).toBe(0);
    expect(store.count()).toBe(10);
  });

  it('removes acked ops while keeping a catch-up tail', () => {
    // A device that has acknowledged everything.
    store.ackDevice('dev-a', 10);
    const dev = device('dev-a');
    for (let i = 0; i < 100; i++) store.append([dev.createTask({ title: `t${i}` })]);
    store.ackDevice('dev-a', store.lastSeq());

    const removed = store.maybeCompact(50);
    expect(removed).toBeGreaterThan(0);
    // The last ~half of the log must survive for an offline client.
    expect(store.count()).toBeGreaterThan(0);
    expect(store.lastSeq()).toBeGreaterThan(0);
  });

  it('bumps the generation when asked, so clients can be forced to resync', () => {
    expect(store.generation()).toBe(1);
    expect(store.bumpGeneration()).toBe(2);
    expect(store.generation()).toBe(2);
  });
});
