/**
 * Does the installed app actually work offline?
 *
 * This is the central promise of an offline-first PWA and of this whole design,
 * and until now it was untested. `check-pwa.mjs` verifies the service worker is
 * *served* and that it excludes `/api/`; that is not the same as proving the app
 * still opens with no network.
 *
 * The test is deliberately adversarial about what "offline" means.
 *
 * ## How offline is simulated, and why it matters
 *
 * Playwright's `context.setOffline(true)` is the obvious tool and it is the wrong
 * one here: it blocks requests in the browser process *before* they reach the
 * service worker, so the worker's cache-first path is never consulted. Using it
 * produced a confident, false "the app does not work offline" verdict while the
 * cache was in fact serving everything correctly.
 *
 * Real network loss lets the request reach the service worker, which then falls
 * back to its cache. That is what this test emulates, via the Chrome DevTools
 * Protocol, and it is the only version of the test that means anything.
 *
 * The sequence:
 *   1. load the app once so the service worker installs and caches the shell,
 *   2. cut the network with genuine emulation,
 *   3. reload, and assert the app renders,
 *   4. edit a task while offline and assert it survives another reload,
 *   5. restore the network and assert the queued edit reaches the server.
 *
 * Usage:  node scripts/e2e-offline.mjs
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
const LOCAL_PORT = 18482;
const BASE = `http://127.0.0.1:${LOCAL_PORT}`;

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

async function main() {
  console.log(`MineCal offline behaviour against ${BASE}`);

  const token = ssh(['sed -n "s/^MINECAL_TOKEN=//p" ~/Projects/minecal-server/.env']).stdout.trim();
  if (!token) throw new Error('could not read the token');

  const statsBefore = await fetch(`${BASE}/api/stats`, {
    headers: { authorization: `Bearer ${token}` },
  }).then((r) => r.json());

  const browser = await chromium.launch();
  // A persistent-ish context is not needed: the service worker and IndexedDB
  // live for the lifetime of the context, which is all one "session" requires.
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  await context.addInitScript(([t]) => localStorage.setItem('minecal:token', t), [token]);
  const page = await context.newPage();

  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  // ---------------------------------------------------------------------
  section('first load installs the service worker');
  // ---------------------------------------------------------------------
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-date]', { timeout: 20_000 });

  // The worker must reach "activated" before it can serve anything.
  let swState = null;
  for (let i = 0; i < 60; i++) {
    swState = await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return 'unsupported';
      const reg = await navigator.serviceWorker.getRegistration();
      if (!reg) return null;
      return reg.active ? 'activated' : reg.installing ? 'installing' : 'waiting';
    });
    if (swState === 'activated') break;
    await page.waitForTimeout(250);
  }
  check('the service worker activates', swState === 'activated', String(swState));

  // Confirm the shell really is in the cache, rather than assuming activation
  // implies caching.
  const cached = await page.evaluate(async () => {
    const names = await caches.keys();
    const out = {};
    for (const n of names) {
      const cache = await caches.open(n);
      out[n] = (await cache.keys()).map((r) => new URL(r.url).pathname);
    }
    return out;
  });
  const allCached = Object.values(cached).flat();
  check(
    'the app shell is cached',
    allCached.some((p) => p === '/' || p === '/index.html'),
    `${allCached.length} entries`,
  );
  check(
    'the API is deliberately not cached',
    !allCached.some((p) => p.startsWith('/api/')),
  );

  // ---------------------------------------------------------------------
  section('the network really is cut');
  // ---------------------------------------------------------------------
  // Genuine network emulation, not `setOffline`: see the note at the top of this
  // file for why the difference decides whether this test means anything.
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  const goOffline = (offline) =>
    cdp.send('Network.emulateNetworkConditions', {
      offline,
      latency: 0,
      downloadThroughput: offline ? 0 : -1,
      uploadThroughput: offline ? 0 : -1,
    });
  await goOffline(true);
  await page.waitForTimeout(300);

  // Prove the cut is real: the API must now be unreachable from the page. If this
  // succeeded, the later assertions would pass for the wrong reason.
  const apiReachable = await page.evaluate(async (base) => {
    try {
      const r = await fetch(`${base}/api/health`, { cache: 'no-store' });
      return r.ok;
    } catch {
      return false;
    }
  }, BASE);
  check('the API is unreachable while offline', apiReachable === false);

  // ---------------------------------------------------------------------
  section('the app still opens offline');
  // ---------------------------------------------------------------------
  await page.reload({ waitUntil: 'domcontentloaded' });
  let rendered = false;
  try {
    await page.waitForSelector('[data-date]', { timeout: 15_000 });
    rendered = true;
  } catch {
    rendered = false;
  }
  check('the app renders after an offline reload', rendered);

  if (rendered) {
    const columns = await page.locator('[data-date]').count();
    check('all seven day columns are present offline', columns === 7, `${columns} columns`);
  }

  // ---------------------------------------------------------------------
  section('editing offline');
  // ---------------------------------------------------------------------
  const marker = `offline-${Date.now()}`;
  let edited = false;
  if (rendered) {
    const day = page.locator('[data-date]').first();
    const addBtn = day.locator('button[aria-label^="Add a task"]');
    if (await addBtn.count()) await addBtn.first().click();
    else await day.locator('.minecal-day-body').dblclick({ position: { x: 40, y: 10 } });
    const composer = day.locator('input[placeholder="New task"]');
    try {
      await composer.waitFor({ timeout: 5000 });
      await composer.fill(marker);
      await composer.press('Enter');
      await page.waitForTimeout(600);
      edited = (await page.locator('.minecal-row-label', { hasText: marker }).count()) > 0;
    } catch {
      edited = false;
    }
  }
  check('a task can be created while offline', edited);

  // It must survive a reload, which is IndexedDB persistence under the service
  // worker rather than a server round trip.
  if (edited) {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-date]', { timeout: 15_000 });
    await page.waitForTimeout(600);
    const survived = await page.locator('.minecal-row-label', { hasText: marker }).count();
    check('the offline edit survives another offline reload', survived > 0);
  }

  // ---------------------------------------------------------------------
  section('reconnecting delivers the queued work');
  // ---------------------------------------------------------------------
  await goOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));

  let delivered = false;
  for (let i = 0; i < 60; i++) {
    const stats = await fetch(`${BASE}/api/stats`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    if (stats.lastSeq > statsBefore.lastSeq) {
      delivered = true;
      break;
    }
    await page.waitForTimeout(250);
  }
  check('the queued offline edit reached the server', delivered);

  check('no uncaught page errors during the session', errors.length === 0, errors.slice(0, 2).join(' | '));

  await browser.close();

  const failed = results.filter((r) => !r.ok);
  await mkdir(artifacts, { recursive: true });
  await writeFile(
    join(artifacts, 'e2e-offline.json'),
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
