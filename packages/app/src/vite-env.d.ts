/// <reference types="vite/client" />

/**
 * Environment variables this app reads at build time.
 *
 * Declared explicitly so a typo in a variable name is a compile error rather
 * than a silently empty string — which, for the default server address, would
 * mean the desktop app quietly having nowhere to connect to.
 */
interface ImportMetaEnv {
  /** Absolute sync-server address, used as the desktop app's default. */
  readonly VITE_DEFAULT_ENDPOINT?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
