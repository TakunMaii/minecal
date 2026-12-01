/**
 * The sync client.
 *
 * Owns the conversation with the server: push whatever is queued locally, pull
 * whatever is new, and fold the result into the replica. It is deliberately
 * independent of React — the UI subscribes to "state changed" and re-renders,
 * which keeps the networking logic testable and stops a slow request from
 * janking a drag.
 *
 * Offline behaviour is the default, not a special case: a mutation is written to
 * the local log and the pending queue before any network attempt, and the UI
 * updates immediately. If the request fails, the op simply stays queued.
 */

import {
  DEFAULT_SETTINGS,
  Hlc,
  OpBuilder,
  Replica,
  type Op,
  type SyncResponse,
  type SyncedSettings,
} from '@minecal/shared';

import { LocalDb, saveSnapshot } from './local-db.ts';

export type SyncStatus = 'idle' | 'syncing' | 'offline' | 'error';

export interface SyncState {
  status: SyncStatus;
  /** Ops written locally but not yet acknowledged by the server. */
  pendingCount: number;
  /** Server sequence the client has caught up to. */
  sinceSeq: number;
  lastSyncAt: number | null;
  lastError: string | null;
  online: boolean;
}

/** How the client reaches the server. */
export interface SyncTransport {
  sync(body: { deviceId: string; sinceSeq: number; ops: Op[] }): Promise<SyncResponse>;
  /** Long poll: resolve when the server's sequence moves past `since`. */
  wait(since: number, signal: AbortSignal): Promise<void>;
}

/** Backoff schedule, in milliseconds, capped and jittered. */
const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

export interface SyncClientOptions {
  transport: SyncTransport;
  db: LocalDb;
  deviceId: string;
  /** Retained so a fresh HLC can be seeded from the replica after replay. */
  replica: Replica;
  onStateChange?: (state: SyncState) => void;
  /** Called after any change to the replica's contents. */
  onDataChange?: () => void;
}

export class SyncClient {
  private transport: SyncTransport;
  private readonly db: LocalDb;
  readonly deviceId: string;
  readonly replica: Replica;

  private builder: OpBuilder;
  private state: SyncState = {
    status: 'idle',
    pendingCount: 0,
    sinceSeq: 0,
    lastSyncAt: null,
    lastError: null,
    online: typeof navigator === 'undefined' ? true : navigator.onLine,
  };

  private onStateChange: ((state: SyncState) => void) | undefined;
  private onDataChange: (() => void) | undefined;

  private running = false;
  private loopAbort: AbortController | null = null;
  private attempts = 0;
  private serverGeneration = 1;
  /**
   * The sync request currently in flight, if any.
   *
   * Coalescing instead of rejecting is important: a burst of edits each calls
   * `syncOnce`, and if a second call simply returned early its ops might sit
   * queued until the long poll happened to wake up. Awaiting the in-flight
   * request means the caller knows the queue was actually drained.
   */
  private inFlight: Promise<boolean> | null = null;

  constructor(options: SyncClientOptions) {
    this.transport = options.transport;
    this.db = options.db;
    this.deviceId = options.deviceId;
    this.replica = options.replica;
    this.onStateChange = options.onStateChange;
    this.onDataChange = options.onDataChange;
    this.builder = OpBuilder.seeded(this.deviceId, this.replica);
  }

  // -- lifecycle ------------------------------------------------------------

  /**
   * Restore persisted state and prepare for syncing.
   * Must be called before `start`.
   */
  async hydrate(): Promise<void> {
    const storedOps = await this.db.allOps();
    this.replica.applyAll(storedOps);

    const sinceSeq = (await this.db.getMeta<number>('sinceSeq')) ?? 0;
    this.serverGeneration = (await this.db.getMeta<number>('serverGeneration')) ?? 1;
    const pendingCount = await this.db.pendingCount();

    // Seed the clock from everything we have seen so a restart cannot produce a
    // timestamp that sorts before an existing one.
    this.builder = OpBuilder.seeded(this.deviceId, this.replica);

    this.patch({ sinceSeq, pendingCount });
  }

  /** Begin the sync loop. Safe to call repeatedly. */
  start(): void {
    if (this.running) return;
    this.running = true;
    void this.loop();
  }

  stop(): void {
    this.running = false;
    this.loopAbort?.abort();
    this.loopAbort = null;
  }

  // -- mutation -------------------------------------------------------------

  /**
   * Record a locally-produced op: apply it, persist it, queue it, and kick the
   * sync loop. This is the only entry point the UI uses to change data.
   *
   * The returned promise resolves once delivery has been *attempted*, not once it
   * has succeeded — a failure leaves the op queued, which is the whole point of
   * being offline-first. Callers that need certainty can await `flush()`.
   */
  async commit(op: Op | null): Promise<void> {
    if (!op) return;

    // Apply locally first so the UI is instant, then persist. The order matters:
    // if persistence throws we have only changed in-memory state, which a reload
    // discards, rather than leaving a task that exists nowhere.
    this.replica.apply(op);
    await this.db.enqueue(op);
    await this.db.putServerOps([op], new Map([[op.opId, 0]]));

    await this.refreshPendingCount();
    this.onDataChange?.();
    // `flush`, not `syncOnce`. `syncOnce` coalesces onto a request that may
    // already be running — and that request was built before this op existed, so
    // it cannot carry it. Awaiting the in-flight request and then syncing again
    // is what guarantees the change is actually attempted.
    await this.flush();
  }

  /** Commit several ops as one unit, preserving their order. */
  async commitAll(ops: (Op | null)[]): Promise<void> {
    const real = ops.filter((op): op is Op => op !== null);
    if (real.length === 0) return;
    for (const op of real) this.replica.apply(op);
    await this.db.enqueueMany(real);
    await this.db.putServerOps(real, new Map(real.map((op) => [op.opId, 0])));
    await this.refreshPendingCount();
    this.onDataChange?.();
    await this.flush();
  }

  /** A builder bound to this client's clock and device. */
  get ops(): OpBuilder {
    return this.builder;
  }

  getState(): SyncState {
    return { ...this.state };
  }

  // -- sync -----------------------------------------------------------------

  /**
   * Perform a single push/pull round trip.
   *
   * If a request is already in flight, its promise is returned rather than
   * starting a second one — the two would race to advance `sinceSeq` and could
   * apply the same ops twice.
   */
  async syncOnce(): Promise<boolean> {
    if (this.inFlight) return this.inFlight;

    const promise = this.runSync();
    this.inFlight = promise;
    try {
      return await promise;
    } finally {
      // Only clear if this is still the current request, so a newer one that
      // replaced it is not clobbered.
      if (this.inFlight === promise) this.inFlight = null;
    }
  }

  /** Await any in-flight sync, then perform one more if work is queued. */
  async flush(): Promise<void> {
    await this.inFlight;
    if (this.state.pendingCount > 0) await this.syncOnce();
  }

  private async runSync(): Promise<boolean> {
    const pending = await this.db.pending();
    this.patch({ status: 'syncing' });

    try {
      const response = await this.transport.sync({
        deviceId: this.deviceId,
        sinceSeq: this.state.sinceSeq,
        ops: pending,
      });

      // A generation bump means the server's log was compacted or reset; the
      // only safe response is to discard cursors and pull from zero.
      if (response.generation > this.serverGeneration) {
        this.serverGeneration = response.generation;
        await this.db.setMeta('serverGeneration', response.generation);
        await this.db.setMeta('sinceSeq', 0);
        this.patch({ sinceSeq: 0 });
        this.attempts = 0;
        return true;
      }

      // Drop acknowledged ops from the queue. Anything not mentioned stays, so a
      // partially-applied batch retries correctly.
      if (response.acked.length > 0) {
        await this.db.dequeue(response.acked);
      }

      let changed = false;
      if (response.ops.length > 0) {
        // The clock must observe incoming timestamps *before* the replica folds
        // them in, so that a local write made immediately afterwards sorts after
        // everything just received.
        let maxIncoming = 0;
        for (const op of response.ops) if (op.ts > maxIncoming) maxIncoming = op.ts;
        if (maxIncoming > 0) this.builder.clock.observe(maxIncoming);

        changed = this.replica.applyAll(response.ops) > 0;
        // Use the server's own sequence numbers.
        //
        // This used to number the incoming ops by incrementing `sinceSeq`, which
        // looked equivalent and was not: after the server's log was reset, every
        // client re-numbered the same ops from 1, so five different ops shared
        // `seq 1` and local ordering no longer meant anything. Taking the number
        // the server assigned keeps every client consistent by construction.
        const seqs = new Map<string, number>();
        for (const op of response.ops) {
          if (typeof op.seq === 'number') seqs.set(op.opId, op.seq);
        }
        await this.db.putServerOps(response.ops, seqs);
      }

      const pendingCount = await this.db.pendingCount();
      this.attempts = 0;
      this.patch({
        status: 'idle',
        sinceSeq: response.lastSeq,
        pendingCount,
        lastSyncAt: Date.now(),
        lastError: null,
        online: true,
      });
      await this.db.setMeta('sinceSeq', response.lastSeq);
      await this.db.setMeta('serverGeneration', response.generation);

      if (changed) this.onDataChange?.();
      this.persistSnapshot();
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // A failed request leaves the queue untouched, so nothing is lost.
      this.patch({
        status: 'offline',
        online: typeof navigator === 'undefined' ? false : navigator.onLine,
        lastError: message,
      });
      return false;
    }
  }

  /**
   * The main loop: sync, then wait for the server to say something changed, then
   * sync again. Falls back to exponential backoff whenever a round trip fails.
   */
  private async loop(): Promise<void> {
    while (this.running) {
      const ok = await this.syncOnce();

      if (!this.running) break;

      if (!ok) {
        const delay = BACKOFF_MS[Math.min(this.attempts, BACKOFF_MS.length - 1)] ?? 30_000;
        this.attempts += 1;
        // Jitter so several devices coming back at once do not synchronise.
        await sleep(delay + Math.random() * 500);
        continue;
      }

      // If work is still queued (a burst of edits), go straight round again.
      if (this.state.pendingCount > 0) continue;

      this.loopAbort = new AbortController();
      try {
        await this.transport.wait(this.state.sinceSeq, this.loopAbort.signal);
      } catch {
        // Long poll failed or was aborted; a short pause avoids a hot loop.
        await sleep(1_000);
      } finally {
        this.loopAbort = null;
      }
    }
  }

  /**
   * Replace the transport, e.g. after the user enters an endpoint and token.
   *
   * The app starts before any credentials exist, so the client is given a
   * transport that always fails — which is correct while there is nothing to talk
   * to. But it must be possible to swap that out once the user configures the
   * connection, and an earlier revision had no way to do it: the transport was
   * `readonly` and fixed at construction, so pasting a token saved it to storage
   * and left the running client still pointed at the failing stub. The UI's own
   * toast gave it away — it said "Restart the app to connect".
   *
   * Swapping resets the retry backoff and restarts the loop, so the connection
   * comes up immediately rather than after the current backoff expires.
   */
  setTransport(transport: SyncTransport): void {
    this.transport = transport;
    this.attempts = 0;

    // Drop any request that is already in flight.
    //
    // This is the important part. `syncOnce` coalesces: if a request is running
    // it returns that promise rather than starting a new one. When the transport
    // is swapped mid-request, the old request is talking to the *old* server
    // (usually the failing stub, or a long-poll that will never return), so
    // `kick()` would simply join it and the new transport would never be used.
    // The visible symptom was an indicator stuck on "Syncing…" forever.
    //
    // The old promise is deliberately not awaited — it belongs to a transport
    // that is no longer in use, and its result is irrelevant.
    this.inFlight = null;
    this.loopAbort?.abort();
    this.loopAbort = null;

    // Reflect that the connection is being re-established.
    this.patch({ lastError: null, status: 'idle' });

    // Restart the loop so it picks up the new transport from the top of its next
    // iteration. `start()` returns immediately if it is already running, so the
    // previous loop is left to notice the aborted long-poll and continue.
    this.start();
    this.kick();
  }

  /** Force an immediate sync, e.g. when the window regains focus. */
  kick(): void {
    this.attempts = 0;
    void this.syncOnce();
  }

  /**
   * Discard all local state and pull everything from the server again.
   *
   * This is the "Force full resync" action. It has to reset the cursor in *both*
   * places it lives — the in-memory `state.sinceSeq` used to build the next
   * request, and the persisted copy — because they are what the server is asked
   * from. An earlier revision reset only the persisted copy, so the client asked
   * for ops after its old cursor while having just deleted everything before it:
   * the data was gone locally and never came back. That is the one failure mode a
   * resync must not have, since it exists precisely to recover from a bad state.
   *
   * The replica is cleared here too, so callers cannot forget to do it in the
   * right order.
   */
  async hardResync(): Promise<boolean> {
    // Remember whether the sync loop was running, because `stop()` below clears
    // the flag. An earlier revision wrote `if (this.running) this.start()`, which
    // was always false — `stop()` had just set it — so the loop never came back
    // and the client sat idle after a resync, showing an empty week.
    const wasRunning = this.running;

    this.stop();
    this.inFlight = null;

    await this.db.clear();
    this.replica.tasks.clear();
    this.replica.subtasks.clear();
    this.replica.seenOps.clear();
    this.replica.log.length = 0;
    this.replica.settings = { ...DEFAULT_SETTINGS };
    this.replica.settingsClock = 0;
    this.replica.settingsDevice = '';

    // Both cursors, together.
    this.serverGeneration = 1;
    await this.db.setMeta('sinceSeq', 0);
    await this.db.setMeta('serverGeneration', 1);
    this.patch({ sinceSeq: 0, pendingCount: 0, lastError: null, status: 'idle' });

    // The clock is re-seeded from the emptied replica, so a fresh sync cannot
    // produce a timestamp that sorts before what the server already has.
    this.builder = OpBuilder.seeded(this.deviceId, this.replica);

    this.attempts = 0;
    const ok = await this.syncOnce();

    // Restart the loop afterwards, so it cannot race the refetch above. The
    // refetch has already advanced the cursor, so the loop resumes from the right
    // place rather than re-pulling from zero.
    if (wasRunning) this.start();

    if (!ok) this.patch({ status: 'offline' });
    return ok;
  }

  // -- helpers --------------------------------------------------------------

  private async refreshPendingCount(): Promise<void> {
    // Read the authoritative count rather than adjusting a local counter, so a
    // failed write cannot leave the badge showing a number that is not real.
    const pendingCount = await this.db.pendingCount();
    this.patch({ pendingCount });
  }

  private persistSnapshot(): void {
    saveSnapshot({
      ops: this.replica.log.slice(-2_000),
      pending: [],
      sinceSeq: this.state.sinceSeq,
      deviceId: this.deviceId,
      settings: this.replica.settings,
      serverGeneration: this.serverGeneration,
      savedAt: Date.now(),
    });
  }

  private patch(partial: Partial<SyncState>): void {
    this.state = { ...this.state, ...partial };
    this.onStateChange?.(this.getState());
  }

  /** Replace the settings handler, used when the UI remounts. */
  setHandlers(handlers: {
    onStateChange?: (state: SyncState) => void;
    onDataChange?: () => void;
  }): void {
    this.onStateChange = handlers.onStateChange;
    this.onDataChange = handlers.onDataChange;
  }

  /** Current settings from the replica, falling back to defaults. */
  get settings(): SyncedSettings {
    return this.replica.settings;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// HTTP transport
// ---------------------------------------------------------------------------

/** Where the client should talk to. Stored per device, not synced. */
const ENDPOINT_KEY = 'minecal:endpoint';
const TOKEN_KEY = 'minecal:token';

/**
 * The default server address, if the build was given one.
 *
 * A blank endpoint means "same origin" — correct for the PWA, where the app is
 * served by the sync server itself, and useless in the desktop shell, where the
 * origin is `tauri://localhost` and a relative `/api/sync` can never reach
 * anything. A desktop build therefore wants a default, and the address is not
 * baked into this source: it comes from `VITE_DEFAULT_ENDPOINT` at build time,
 * so nobody's private hostname ends up in the repository.
 *
 * Set it in `.env.local` (gitignored) or in the environment:
 *
 *     VITE_DEFAULT_ENDPOINT=https://calendar.example.com
 */
export const DEFAULT_ENDPOINT: string =
  (import.meta.env?.VITE_DEFAULT_ENDPOINT as string | undefined) ?? '';

/** True when running inside the Tauri shell rather than a browser. */
export function isDesktopShell(): boolean {
  return (
    typeof window !== 'undefined' &&
    ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)
  );
}

/**
 * The configured endpoint, or the sensible default for this platform.
 *
 * An explicit value always wins. Otherwise the desktop app gets the known server
 * and the browser gets same-origin, which is what makes "leave it blank" work in
 * both.
 */
export function getEndpoint(): string {
  const stored = localStorage.getItem(ENDPOINT_KEY) ?? '';
  if (stored.length > 0) return stored;
  return isDesktopShell() ? DEFAULT_ENDPOINT : '';
}

export function setEndpoint(url: string): void {
  localStorage.setItem(ENDPOINT_KEY, url.replace(/\/+$/, ''));
}

export function getToken(): string {
  return localStorage.getItem(TOKEN_KEY) ?? '';
}

export function setToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token);
}

/**
 * The real transport.
 *
 * Requests carry an abort timeout so a stalled connection cannot wedge the sync
 * loop forever — important on a phone moving between networks.
 */
export class HttpTransport implements SyncTransport {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;

  constructor(baseUrl: string, token: string, timeoutMs = 20_000) {
    this.baseUrl = baseUrl;
    this.token = token;
    this.timeoutMs = timeoutMs;
  }

  private url(path: string): string {
    const base = this.baseUrl.replace(/\/+$/, '');
    return base.length > 0 ? `${base}${path}` : path;
  }

  private headers(): HeadersInit {
    return {
      'content-type': 'application/json',
      authorization: `Bearer ${this.token}`,
    };
  }

  async sync(body: { deviceId: string; sinceSeq: number; ops: Op[] }): Promise<SyncResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(this.url('/api/sync'), {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (res.status === 401) throw new Error('unauthorized: check your access token');
      if (!res.ok) throw new Error(`sync failed: HTTP ${res.status}`);
      return (await res.json()) as SyncResponse;
    } finally {
      clearTimeout(timer);
    }
  }

  async wait(since: number, signal: AbortSignal): Promise<void> {
    // The server caps how long it holds the connection, so the request timeout
    // here is generous and the caller's signal is what actually ends it.
    const res = await fetch(this.url(`/api/wait?since=${since}`), {
      headers: this.headers(),
      signal,
    });
    if (!res.ok) throw new Error(`wait failed: HTTP ${res.status}`);
  }
}

/** Build a transport from stored settings, or null when unconfigured. */
export function transportFromStorage(): HttpTransport | null {
  const endpoint = getEndpoint();
  const token = getToken();
  if (token.length === 0) return null;
  return new HttpTransport(endpoint, token);
}

/** Seed an HLC from a replica, for callers that build their own builder. */
export function clockFor(replica: Replica): Hlc {
  return new Hlc(replica.maxTimestamp());
}
