/**
 * Configuration.
 *
 * Everything is environment-driven with sensible defaults so the server runs
 * with no configuration at all in development, and reads a small env file in
 * production. Anything security-relevant (the token, the bind address) is
 * explicit rather than guessed.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFileSync, existsSync } from 'node:fs';

export interface Config {
  host: string;
  port: number;
  /** Path to the SQLite database file. */
  dbPath: string;
  /** Bearer token every client must present. */
  token: string;
  /** Directory of built static assets to serve, if present. */
  staticDir: string | null;
  /** Seconds a client may wait between long-poll sync requests. */
  pollTimeoutSeconds: number;
  /** Maximum ops returned in one sync response. */
  maxOpsPerSync: number;
  /** Ops are compacted once every device has acknowledged past them. */
  compactAfterOps: number;
  /** Trust `X-Forwarded-For`, which is correct behind the Cloudflare tunnel. */
  trustProxy: boolean;
  logLevel: string;
}

/** Minimal `.env` reader: `KEY=value`, `#` comments, optional quotes. */
export function loadEnvFile(path: string): void {
  if (!existsSync(path)) return;
  const text = readFileSync(path, 'utf8');
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key.length > 0 && process.env[key] === undefined) process.env[key] = value;
  }
}

function num(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return value === '1' || value.toLowerCase() === 'true' || value.toLowerCase() === 'yes';
}

/**
 * Load configuration for this process.
 *
 * A `.env` file in the working directory is read first, then real environment
 * variables are allowed to override it. That order matters: the systemd unit
 * passes an `EnvironmentFile`, and an operator overriding one value on the
 * command line should not have to edit the file.
 *
 * `loadEnvFile` only fills variables that are not already set, so the two
 * sources compose without either winning accidentally.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Load `.env` from the working directory before reading anything, so a plain
  // `node src/index.ts` behaves the same as the systemd service.
  loadEnvFile(env.MINECAL_ENV_FILE ?? join(process.cwd(), '.env'));

  const dataDir = env.MINECAL_DATA_DIR ?? join(homedir(), '.local', 'share', 'minecal');
  const staticDir = env.MINECAL_STATIC_DIR ?? '';

  return {
    // Default to loopback: the tunnel dials this from the same machine, so the
    // port never needs to face the network. Opening it is an explicit choice.
    host: env.MINECAL_HOST ?? '127.0.0.1',
    port: num(env.MINECAL_PORT, 8477),
    dbPath: env.MINECAL_DB ?? join(dataDir, 'minecal.db'),
    token: env.MINECAL_TOKEN ?? '',
    staticDir: staticDir.length > 0 && existsSync(staticDir) ? staticDir : null,
    pollTimeoutSeconds: num(env.MINECAL_POLL_TIMEOUT, 25),
    maxOpsPerSync: num(env.MINECAL_MAX_OPS, 500),
    compactAfterOps: num(env.MINECAL_COMPACT_AFTER, 5_000),
    trustProxy: bool(env.MINECAL_TRUST_PROXY, true),
    logLevel: env.MINECAL_LOG_LEVEL ?? 'info',
  };
}

/** Problems that should stop the server from starting. */
export function validateConfig(config: Config): string[] {
  const problems: string[] = [];
  if (config.token.length < 16) {
    problems.push(
      'MINECAL_TOKEN must be set to a secret of at least 16 characters. ' +
        'Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64url\'))"',
    );
  }
  if (config.port < 1 || config.port > 65_535) problems.push('MINECAL_PORT is out of range');
  if (config.maxOpsPerSync < 1) problems.push('MINECAL_MAX_OPS must be positive');
  return problems;
}
