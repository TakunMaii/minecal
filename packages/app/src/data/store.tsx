/**
 * The React binding for the sync client.
 *
 * A small external store plus `useSyncExternalStore`, rather than a state
 * library. The sync client is the single source of truth and it lives outside
 * React; React only needs to be told when to re-read. That avoids duplicating
 * state, which is the usual source of "the UI and the data disagree" bugs.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import {
  DEFAULT_SETTINGS,
  Replica,
  newDeviceId,
  type Op,
  type SyncedSettings,
} from '@minecal/shared';

import { LocalDb } from './local-db.ts';
import {
  HttpTransport,
  SyncClient,
  getEndpoint,
  getToken,
  setEndpoint as persistEndpoint,
  setToken as persistToken,
  transportFromStorage,
  type SyncState,
} from './sync-client.ts';

const DEVICE_KEY = 'minecal:deviceId';

/** Resolve this installation's stable device id. */
export function ensureDeviceId(): string {
  let id = localStorage.getItem(DEVICE_KEY);
  if (!id) {
    id = newDeviceId();
    localStorage.setItem(DEVICE_KEY, id);
  }
  return id;
}

export interface MineCalApi {
  client: SyncClient;
  db: LocalDb;
  /** Bumped whenever the replica's contents change, to trigger a re-read. */
  version: number;
  syncState: SyncState;
  /** Persisted connection settings. */
  endpoint: string;
  token: string;
  configured: boolean;
  updateConnection(endpoint: string, token: string): void;
  /** Replace the locally stored data with a fresh pull from the server. */
  resync(): Promise<void>;
}

const Ctx = createContext<MineCalApi | null>(null);

export function MineCalProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [version, setVersion] = useState(0);
  const [syncState, setSyncState] = useState<SyncState>({
    status: 'idle', pendingCount: 0, sinceSeq: 0,
    lastSyncAt: null, lastError: null, online: true,
  });
  const [endpoint, setEndpointState] = useState(() => getEndpoint());
  const [token, setTokenState] = useState(() => getToken());

  // Constructed once. The ref holds the live instance for the component's life.
  const built = useRef<{ client: SyncClient; db: LocalDb } | null>(null);

  if (built.current === null) {
    const db = new LocalDb();
    const replica = new Replica();
    const deviceId = ensureDeviceId();
    const transport = transportFromStorage();
    const client = new SyncClient({
      // Until a connection is configured, a transport that always fails keeps
      // the app fully usable offline — which is the intended default anyway.
      transport: transport ?? {
        sync: async () => {
          throw new Error('not configured');
        },
        wait: async (_since, signal) =>
          new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true });
          }),
      },
      db,
      deviceId,
      replica,
    });
    built.current = { client, db };
  }

  const { client, db } = built.current;

  // Open the database, replay the log, and start syncing exactly once.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await db.open();
      await client.hydrate();
      if (cancelled) return;

      client.setHandlers({
        onStateChange: (s) => setSyncState(s),
        onDataChange: () => setVersion((v) => v + 1),
      });
      setSyncState(client.getState());
      setVersion((v) => v + 1);
      setReady(true);

      // Only start the network loop once a token exists; otherwise the app would
      // spin on failures it can never resolve.
      if (getToken().length > 0) client.start();
    })();
    return () => {
      cancelled = true;
      client.stop();
    };
  }, [client, db]);

  // Reconnect immediately when the browser or OS reports the network is back,
  // and re-sync when the window regains focus (a phone returning from the
  // background may have missed the long poll).
  useEffect(() => {
    const onOnline = (): void => client.kick();
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') client.kick();
    };
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [client]);

  const updateConnection = useCallback(
    (nextEndpoint: string, nextToken: string) => {
      const trimmedEndpoint = nextEndpoint.trim().replace(/\/+$/, '');
      const trimmedToken = nextToken.trim();

      persistEndpoint(trimmedEndpoint);
      persistToken(trimmedToken);
      setEndpointState(trimmedEndpoint);
      setTokenState(trimmedToken);

      // Point the running client at the new server immediately.
      //
      // Saving to storage alone is not enough: the client was constructed before
      // any credentials existed and holds whatever transport it was given. Without
      // this swap the app keeps using the failing stub until it is reloaded, which
      // is why pasting a token used to leave it stuck on "Offline".
      client.setTransport(new HttpTransport(trimmedEndpoint, trimmedToken));
    },
    [client],
  );

  const resync = useCallback(async () => {
    // Delegated to the client, which resets the cursor in both the places it
    // lives. Doing it here is what broke before: the persisted cursor was reset
    // while the in-memory one was not, so the refetch asked for ops after a
    // cursor whose data had just been deleted.
    await client.hardResync();
    setVersion((v) => v + 1);
  }, [client]);

  const api = useMemo<MineCalApi>(
    () => ({
      client,
      db,
      version,
      syncState,
      endpoint,
      token,
      configured: token.length > 0,
      updateConnection,
      resync,
    }),
    [client, db, version, syncState, endpoint, token, updateConnection, resync],
  );

  // Avoid rendering children against an empty replica before hydration, which
  // would flash an empty week view.
  if (!ready) {
    return <BootSplash />;
  }

  return <Ctx.Provider value={api}>{children}</Ctx.Provider>;
}

function BootSplash() {
  return (
    <div
      style={{
        height: '100%',
        display: 'grid',
        placeItems: 'center',
        color: 'var(--text-muted)',
        fontSize: 14,
      }}
    >
      Loading MineCal…
    </div>
  );
}

export function useMineCal(): MineCalApi {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useMineCal must be used inside <MineCalProvider>');
  return ctx;
}

/**
 * Read the replica's contents.
 *
 * The provider already bumps `version` through the client's `onDataChange`
 * handler, so a component that calls this re-renders exactly when the data
 * changes. Returning `version` makes that dependency explicit and stops a future
 * refactor from silently reading a stale replica.
 */
export function useReplica(): { client: SyncClient; version: number } {
  const api = useMineCal();
  return { client: api.client, version: api.version };
}

/** Settings, with defaults applied. */
export function useSettings(): SyncedSettings {
  const api = useMineCal();
  const version = api.version;
  return useMemo(() => {
    const stored = api.client.settings;
    // A replica that has never seen a settings op reports blanks; merge so the
    // UI always has a complete theme.
    return { ...DEFAULT_SETTINGS, ...stored };
  }, [api.client, version]);
}

/** Commit a mutation and let the sync loop handle delivery. */
export function useCommit(): (op: Op | null | (Op | null)[]) => Promise<void> {
  const api = useMineCal();
  return useCallback(
    async (op) => {
      if (Array.isArray(op)) await api.client.commitAll(op);
      else await api.client.commit(op);
    },
    [api.client],
  );
}
