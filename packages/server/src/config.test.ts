/**
 * Configuration tests.
 *
 * These exist because of a real bug: `loadEnvFile` was written, documented as
 * being used, and relied on by the systemd unit — but never actually called, so
 * `.env` silently did nothing. Nothing tested it, so nothing caught it.
 *
 * The tests therefore assert the behaviour end to end: that a `.env` file on disk
 * changes the resulting config, that real environment variables win over it, and
 * that the startup validation refuses to run without a usable token.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadConfig, loadEnvFile, validateConfig } from './config.ts';

let dir: string;
const savedEnv = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'minecal-config-'));
  // Start from a clean slate so ambient variables cannot influence a test.
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('MINECAL_')) delete process.env[key];
  }
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('MINECAL_')) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
});

/** Write a `.env` file and return its path. */
function writeEnv(contents: string): string {
  const path = join(dir, '.env');
  writeFileSync(path, contents, 'utf8');
  return path;
}

describe('loadEnvFile', () => {
  it('sets variables from a file', () => {
    const path = writeEnv('MINECAL_TOKEN=from-the-file\nMINECAL_PORT=9999\n');
    loadEnvFile(path);
    expect(process.env.MINECAL_TOKEN).toBe('from-the-file');
    expect(process.env.MINECAL_PORT).toBe('9999');
  });

  it('ignores comments, blank lines and lines without an equals sign', () => {
    const path = writeEnv(
      ['# a comment', '', '   ', 'NOT_A_PAIR', 'MINECAL_TOKEN=kept'].join('\n'),
    );
    loadEnvFile(path);
    expect(process.env.MINECAL_TOKEN).toBe('kept');
    expect(process.env.NOT_A_PAIR).toBeUndefined();
  });

  it('strips surrounding quotes and tolerates spaces around the equals sign', () => {
    const path = writeEnv(
      ['MINECAL_TOKEN = "double quoted"', "MINECAL_DB='single quoted'"].join('\n'),
    );
    loadEnvFile(path);
    expect(process.env.MINECAL_TOKEN).toBe('double quoted');
    expect(process.env.MINECAL_DB).toBe('single quoted');
  });

  it('does not overwrite a variable that is already set', () => {
    // This is what lets a real environment variable take precedence.
    process.env.MINECAL_TOKEN = 'already-set';
    loadEnvFile(writeEnv('MINECAL_TOKEN=from-file'));
    expect(process.env.MINECAL_TOKEN).toBe('already-set');
  });

  it('silently does nothing when the file is absent', () => {
    expect(() => loadEnvFile(join(dir, 'does-not-exist'))).not.toThrow();
  });
});

describe('loadConfig', () => {
  it('reads a .env file from the given path', () => {
    // The core regression: loading a config must actually consult the file.
    const path = writeEnv('MINECAL_TOKEN=a-token-from-the-file\nMINECAL_PORT=4321\n');
    process.env.MINECAL_ENV_FILE = path;

    const config = loadConfig();
    expect(config.token).toBe('a-token-from-the-file');
    expect(config.port).toBe(4321);
  });

  it('lets a real environment variable override the file', () => {
    const path = writeEnv('MINECAL_PORT=1111\nMINECAL_TOKEN=file-token');
    process.env.MINECAL_ENV_FILE = path;
    // Set before loading, so `loadEnvFile` leaves it alone.
    process.env.MINECAL_PORT = '2222';

    const config = loadConfig();
    expect(config.port).toBe(2222);
    expect(config.token).toBe('file-token');
  });

  it('applies documented defaults when nothing is set', () => {
    process.env.MINECAL_ENV_FILE = join(dir, 'nothing-here');
    const config = loadConfig();

    // Loopback by default: the tunnel dials from the same machine, so the port
    // never needs to face the network.
    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(8477);
    expect(config.pollTimeoutSeconds).toBe(25);
    expect(config.maxOpsPerSync).toBe(500);
    expect(config.trustProxy).toBe(true);
    expect(config.staticDir).toBeNull();
  });

  it('ignores a static directory that does not exist, rather than failing later', () => {
    process.env.MINECAL_ENV_FILE = join(dir, 'nothing-here');
    process.env.MINECAL_STATIC_DIR = join(dir, 'not-built-yet');
    expect(loadConfig().staticDir).toBeNull();

    // A real directory is accepted.
    process.env.MINECAL_STATIC_DIR = dir;
    expect(loadConfig().staticDir).toBe(dir);
  });

  it('falls back to the documented default for an unparseable number', () => {
    process.env.MINECAL_ENV_FILE = join(dir, 'nothing-here');
    process.env.MINECAL_PORT = 'not-a-number';
    expect(loadConfig().port).toBe(8477);
  });
});

describe('validateConfig', () => {
  it('refuses to start without a token', () => {
    const problems = validateConfig(loadConfig({}));
    expect(problems.some((p) => p.includes('MINECAL_TOKEN'))).toBe(true);
  });

  it('refuses a token that is too short to be safe', () => {
    const config = { ...loadConfig({}), token: 'short' };
    expect(validateConfig(config).some((p) => p.includes('MINECAL_TOKEN'))).toBe(true);
  });

  it('accepts a sufficiently long token', () => {
    const config = { ...loadConfig({}), token: 'a'.repeat(32) };
    expect(validateConfig(config)).toHaveLength(0);
  });

  it('rejects an out-of-range port', () => {
    const base = { ...loadConfig({}), token: 'a'.repeat(32) };
    expect(validateConfig({ ...base, port: 0 }).length).toBeGreaterThan(0);
    expect(validateConfig({ ...base, port: 70_000 }).length).toBeGreaterThan(0);
  });
});
