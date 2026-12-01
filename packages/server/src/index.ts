/**
 * The MineCal sync server.
 *
 * Three responsibilities, in order of importance:
 *
 *  1. **Accept ops.** POST /api/sync takes a batch of field-level writes, stores
 *     the new ones in an append-only log, and returns everything the client has
 *     not seen yet. One round trip both pushes and pulls.
 *  2. **Serve the app.** The same origin serves the built web client, so the PWA
 *     and the native clients talk to one URL with no CORS in the way.
 *  3. **Stay out of the way.** There is no server-side task model. The server
 *     never decides what a task *is*; it only remembers writes in order. That
 *     keeps it small and means a client upgrade can never strand data.
 */

import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

import type { SyncRequest, SyncResponse } from '@minecal/shared';

import { authorize } from './auth.ts';
import { loadConfig, validateConfig, type Config } from './config.ts';
import { Store, validateOp } from './store.ts';

/** Largest request body we will parse, guarding against memory abuse. */
const MAX_BODY_BYTES = 8 * 1024 * 1024; // 8 MiB

export interface BuildOptions {
  config?: Config;
  /** Inject a store, used by tests to get an in-memory database. */
  store?: Store;
}

export function buildServer(options: BuildOptions = {}): FastifyInstance {
  const config = options.config ?? loadConfig();
  // A caller that injects a store retains ownership of it, so tests can share
  // one database across several server instances without the first shutdown
  // closing it out from under the others.
  const ownsStore = options.store === undefined;
  const store = options.store ?? new Store(config.dbPath);

  const app = Fastify({
    logger: { level: config.logLevel },
    bodyLimit: MAX_BODY_BYTES,
    trustProxy: config.trustProxy,
    // Correlate a client's retries in the logs.
    genReqId: () => randomUUID(),
  });

  app.decorate('minecal', { store, config });

  // The native clients send a bearer token, which is not a cookie, so CORS is
  // only needed for the browser dev server running on another port.
  void app.register(cors, {
    origin: true,
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    credentials: false,
  });

  // -- health --------------------------------------------------------------

  app.get('/api/health', async () => ({
    ok: true,
    service: 'minecal',
    version: '0.1.0',
    ops: store.count(),
    lastSeq: store.lastSeq(),
    generation: store.generation(),
    time: Date.now(),
  }));

  // -- authentication ------------------------------------------------------

  /**
   * Every /api route except health requires the token. Registered as a hook
   * rather than per-route so a new route cannot accidentally ship unauthenticated.
   */
  app.addHook('onRequest', async (request, reply) => {
    const url = request.url.split('?')[0] ?? '';
    if (!url.startsWith('/api/')) return;
    if (url === '/api/health') return;

    const query = request.query as Record<string, unknown> | undefined;
    const queryToken = typeof query?.token === 'string' ? query.token : undefined;
    const failure = authorize(request.headers.authorization, queryToken, config.token);
    if (failure) {
      // Deliberately vague: do not reveal whether the token was absent or wrong.
      await reply.code(401).send({ error: 'unauthorized', message: failure });
    }
  });

  // -- sync ----------------------------------------------------------------

  app.post('/api/sync', async (request, reply) => {
    const body = request.body as Partial<SyncRequest> | undefined;
    if (!body || typeof body !== 'object') {
      return reply.code(400).send({ error: 'bad_request', message: 'body must be a JSON object' });
    }

    const deviceId = typeof body.deviceId === 'string' ? body.deviceId : '';
    if (deviceId.length === 0 || deviceId.length > 128) {
      return reply.code(400).send({ error: 'bad_request', message: 'deviceId is required' });
    }

    const sinceSeqRaw = typeof body.sinceSeq === 'number' ? body.sinceSeq : 0;
    const sinceSeq = Number.isFinite(sinceSeqRaw) && sinceSeqRaw > 0 ? Math.floor(sinceSeqRaw) : 0;

    const incoming = Array.isArray(body.ops) ? body.ops : [];
    if (incoming.length > 5_000) {
      return reply
        .code(413)
        .send({ error: 'too_many_ops', message: 'at most 5000 ops per request' });
    }

    // Validate before storing so a single malformed op cannot abort the batch.
    const valid = incoming.filter((op) => validateOp(op) === null);

    const result = store.append(valid);

    const ops = store.since(sinceSeq, config.maxOpsPerSync);
    const lastSeq = store.lastSeq();

    // Record how far this device has caught up; this gates log compaction.
    store.ackDevice(deviceId, lastSeq);

    const response: SyncResponse = {
      ops,
      lastSeq,
      // Every op the client sent is durably stored at this point — either it was
      // just written, or an earlier attempt already wrote it. Deduplicate, since
      // an op that was already present is reported by both `duplicates` and the
      // mapping over `valid`, and a client that received the same id twice might
      // reasonably wonder which write it refers to.
      acked: [...new Set([...result.duplicates, ...valid.map((op) => op.opId)])],
      serverTime: Date.now(),
      generation: store.generation(),
    };

    if (ops.length > 0) store.maybeCompact(config.compactAfterOps);

    request.log.debug(
      { deviceId, received: incoming.length, stored: result.stored, returned: ops.length, lastSeq },
      'sync',
    );

    return reply.send(response);
  });

  /**
   * Long-poll: block until something new appears after `since`, or time out.
   *
   * This is what makes a change on one device show up on another within a
   * second without hammering the server. It costs one idle connection per
   * client, which is negligible at this scale.
   */
  app.get('/api/wait', async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const since = typeof query.since === 'string' ? Number(query.since) : 0;
    const sinceSeq = Number.isFinite(since) && since > 0 ? Math.floor(since) : 0;

    const deadline = Date.now() + config.pollTimeoutSeconds * 1_000;
    let lastSeq = store.lastSeq();

    while (lastSeq <= sinceSeq && Date.now() < deadline) {
      // Polling the sequence counter is cheap and avoids holding a transaction
      // open, which would block writers.
      await sleep(350);
      lastSeq = store.lastSeq();
    }

    return reply.send({ lastSeq, changed: lastSeq > sinceSeq, time: Date.now() });
  });

  // -- introspection -------------------------------------------------------

  app.get('/api/devices', async () => ({ devices: store.listDevices() }));

  app.get('/api/stats', async () => ({
    ops: store.count(),
    lastSeq: store.lastSeq(),
    minAckedSeq: store.minAckedSeq(),
    generation: store.generation(),
    devices: store.listDevices().length,
  }));

  // -- static client -------------------------------------------------------

  if (config.staticDir) {
    const root = config.staticDir;
    void app.register(fastifyStatic, { root, prefix: '/' });

    // Single-page app: any non-API path renders the shell so client routing and
    // a hard refresh on a deep link both work.
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/')) {
        return reply.code(404).send({ error: 'not_found', message: 'unknown API route' });
      }
      return reply.sendFile('index.html');
    });
  } else {
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/')) {
        return reply.code(404).send({ error: 'not_found', message: 'unknown API route' });
      }
      return reply
        .code(404)
        .send({ error: 'not_found', message: 'no static client is configured' });
    });
  }

  app.addHook('onClose', async () => {
    if (ownsStore) store.close();
  });

  return app;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

declare module 'fastify' {
  interface FastifyInstance {
    minecal: { store: Store; config: Config };
  }
}

// ---------------------------------------------------------------------------
// entry point
// ---------------------------------------------------------------------------

/** True when this file is the process entry point rather than an import. */
function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const problems = validateConfig(config);

  if (problems.length > 0) {
    for (const p of problems) console.error(`error: ${p}`);
    process.exit(1);
  }

  const app = buildServer({ config });

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info({ signal }, 'shutting down');
    try {
      await app.close();
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, 'error during shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  try {
    await app.listen({ host: config.host, port: config.port });
    app.log.info(
      { host: config.host, port: config.port, db: config.dbPath, static: config.staticDir },
      'MineCal server ready',
    );
  } catch (err) {
    app.log.error({ err }, 'failed to start');
    process.exit(1);
  }
}

if (isMainModule()) void main();
