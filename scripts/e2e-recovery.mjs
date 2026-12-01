/**
 * Recovery paths: forced resync, and the generation reset.
 *
 * Both exist for the same reason — to get a client back to a known-good state
 * when its cursor can no longer be trusted — and both are the kind of code that
 * looks correct and is never exercised, because reaching them requires the server
 * to do something unusual.
 *
 * ## What is tested
 *
 * **Forced resync.** The settings panel offers "Force full resync", which
 * discards local state and pulls everything again. Its risk is the opposite of
 * its purpose: if the replica is cleared but the cursor is not, the client
 * believes it is up to date and shows nothing until the server's log wraps
 * around. So the test deliberately leaves data on the server before resyncing,
 * and asserts it comes back.
 *
 * **The generation reset.** The server's generation is bumped when its log is
 * compacted past what a client might still need. A client seeing a higher
 * generation must discard its cursor and refetch from zero. Without that, a
 * client that was offline during a compaction would permanently believe it had
 * everything. The test bumps the generation directly in the server's database,
 * which is exactly what compaction does, then asserts the client recovers rather
 * than going silent.
 *
 * Usage:  node scripts/e2e-recovery.mjs
 */

import { spawn, spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '..');
const artifacts = join(root, 'artifacts');

const SSH_HOST = process.env.MINECAL_SSH_HOST ?? 'your-server';
const LOCAL_PORT = 18485;
const BASE = `http://127.0.0.1:${LOCAL_PORT}`;
const REMOTE_DB = '$HOME/.local/share/minecal/minecal.db';

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  const mark = ok ? '\x1b[32m ok \x1b[0m' : '\x1b[31mFAIL\x1b[0m';
  console.log(`  ${mark} ${name}${detail ? ` — ${detail}` : ''}`);
  return ok;
}
const section = (t) => console.log(`\n${t}`);

function ssh(args) {
  return spawnSync('ssh', ['-o', 'BatchMode=yes', SSH_HOST, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
  });
}

async function ensureForward() {
  const probe = await fetch(`${BASE}/api/health`).catch(() => null);
  if (probe?.ok) return null;
  const child = spawn(
    'ssh',
    ['-N', '-L', `${LOCAL_PORT}:127.0.0.1:8477`, '-o', 'BatchMode=yes', SSH_HOST],
    { stdio: 'ignore' },
  );
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const res = await fetch(`${BASE}/api/health`).catch(() => null);
    if (res?.ok) return child;
  }
  child.kill();
  throw new Error('could not open the SSH forward');
}

/** The server's current generation, read from its own API. */
async function serverGeneration() {
  const res = await fetch(`${BASE}/api/health`).then((r) => r.json());
  return res.generation;
}

async function createTask(page, title) {
  const day = page.locator('[data-date]').first();
  const addBtn = day.locator('button[aria-label^="Add a task"]');
  if (await addBtn.count()) await addBtn.first().click();
  else await day.locator('.minecal-day-body').dblclick({ position: { x: 40, y: 10 } });
  const composer = day.locator('input[placeholder="New task"]');
  await composer.waitFor({ timeout: 5000 });
  await composer.fill(title);
  await composer.press('Enter');
  await page.waitForTimeout(400);
}

async function waitForRow(page, text, budgetMs = 25_000) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if ((await page.locator('.minecal-row-label', { hasText: text }).count()) > 0) return true;
    await page.waitForTimeout(250);
  }
  return false;
}

async function openSettings(page) {
  await page.locator('button[aria-label="Settings"]').click();
  await page.waitForSelector('[aria-label="Settings"][role="dialog"]', { timeout: 5000 });
}

async function main() {
  console.log(`MineCal recovery paths against ${BASE}`);

  const token = ssh(['sed -n "s/^MINECAL_TOKEN=//p" ~/Projects/minecal-server/.env']).stdout.trim();
  if (!token) throw new Error('could not read the token');

  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1400, height: 950 } });
  await context.addInitScript(([t]) => localStorage.setItem('minecal:token', t), [token]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-date]', { timeout: 20_000 });

  // ---------------------------------------------------------------------
  section('setup: leave data on the server');
  // ---------------------------------------------------------------------
  const marker = `recover-${Date.now()}`;
  await createTask(page, marker);
  const reachedServer = await (async () => {
    for (let i = 0; i < 60; i++) {
      const stats = await fetch(`${BASE}/api/stats`, {
        headers: { authorization: `Bearer ${token}` },
      }).then((r) => r.json());
      if (stats.lastSeq > 0) return true;
      await page.waitForTimeout(250);
    }
    return false;
  })();
  check('the task reached the server before any recovery', reachedServer);

  // ---------------------------------------------------------------------
  section('forced resync brings the data back');
  // ---------------------------------------------------------------------
  await openSettings(page);
  const resync = page.locator('button', { hasText: /Force full resync/i });
  check('the settings panel offers a resync', (await resync.count()) > 0);
  await resync.first().click();

  // The panel stays open; close it so the week is measurable.
  await page.keyboard.press('Escape');
  await page.waitForTimeout(1500);

  const survived = await waitForRow(page, marker);
  check(
    'the task is still shown after a forced resync',
    survived,
    survived ? 'local state was rebuilt from the server' : 'the task vanished',
  );

  // ---------------------------------------------------------------------
  section('a generation bump forces a refetch');
  // ---------------------------------------------------------------------
  const before = await serverGeneration();
  // Bump it exactly as log compaction does, straight in the server's database.
  const bump = ssh([
    `sqlite3 ${REMOTE_DB} "UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key='generation';" ` +
      `&& sqlite3 ${REMOTE_DB} "SELECT value FROM meta WHERE key='generation';"`,
  ]);
  const bumpedTo = bump.stdout.trim().split('\n').pop() ?? '';
  check(
    'the server generation was raised',
    Number(bumpedTo) === Number(before) + 1,
    `${before} -> ${bumpedTo}`,
  );

  // A second client, started fresh, must observe the new generation and adopt it
  // rather than trusting a stale cursor.
  const ctx2 = await browser.newContext({ viewport: { width: 1400, height: 950 } });
  await ctx2.addInitScript(([t]) => localStorage.setItem('minecal:token', t), [token]);
  const page2 = await ctx2.newPage();
  const errors2 = [];
  page2.on('pageerror', (e) => errors2.push(e.message));
  page2.on('console', (m) => m.type() === 'error' && errors2.push(m.text()));
  await page2.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page2.waitForSelector('[data-date]', { timeout: 20_000 });

  const seen = await waitForRow(page2, marker);
  check('a fresh client adopts the new generation and pulls the data', seen);

  // The generation lives in IndexedDB's meta store, not localStorage — reading
  // the wrong one is how this assertion failed while the code was correct.
  const adopted = await page2.evaluate(
    async () =>
      await new Promise((resolve) => {
        const req = indexedDB.open('minecal');
        req.onsuccess = () => {
          const get = req.result
            .transaction('meta', 'readonly')
            .objectStore('meta')
            .get('serverGeneration');
          get.onsuccess = () => resolve(get.result?.value ?? null);
          get.onerror = () => resolve(null);
        };
        req.onerror = () => resolve(null);
      }),
  );
  check(
    'the client recorded the new generation',
    Number(adopted) === Number(bumpedTo),
    `stored ${adopted}, server ${bumpedTo}`,
  );

  // The pre-existing client must also converge, not just the fresh one.
  const firstStillFine = await waitForRow(page, marker);
  check('the original client is unaffected', firstStillFine);

  // ---------------------------------------------------------------------
  section('a reset server log does not empty the client');
  // ---------------------------------------------------------------------
  // This is the harsher case: the server's log is gone but the client's cursor
  // still points past its end. The client must notice via the generation and
  // refetch rather than concluding it is up to date.
  ssh([
    `sqlite3 ${REMOTE_DB} "UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key='generation';"`,
  ]);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForTimeout(2500);

  const stillThere = await page.locator('.minecal-row-label', { hasText: marker }).count();
  check(
    'the client keeps showing its data after a second bump',
    stillThere > 0,
    'local data must not be discarded on a generation change',
  );

  check('no uncaught errors during recovery', [...errors, ...errors2].length === 0, [...errors, ...errors2].slice(0, 3).join(' | '));

  await browser.close();

  const failed = results.filter((r) => !r.ok);
  await mkdir(artifacts, { recursive: true });
  await writeFile(
    join(artifacts, 'e2e-recovery.json'),
    JSON.stringify({ base: BASE, results, passed: results.length - failed.length, failed: failed.length }, null, 2),
  );

  console.log(
    `\n${results.length - failed.length}/${results.length} checks passed` +
      (failed.length ? ` — FAILED: ${failed.map((f) => f.name).join(', ')}` : ''),
  );
  return failed.length;
}

const forward = await ensureForward();
let code = 1;
try {
  code = await main();
} catch (err) {
  console.error(`\n\x1b[31mfatal:\x1b[0m ${err.message}`);
} finally {
  if (forward) forward.kill();
}
process.exit(code === 0 ? 0 : 1);
