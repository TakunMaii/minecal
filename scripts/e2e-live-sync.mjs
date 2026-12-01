/**
 * Live propagation between devices.
 *
 * The other suites prove that data *converges* — but they mostly do it by having
 * each side act (reload, reconnect, wait for a long-poll to be re-established).
 * What none of them proves is the property a user actually notices: **if I add a
 * task on my laptop, does it appear on my phone within a few seconds, without me
 * touching the phone?**
 *
 * That is what the long-poll exists for, and it is the sort of thing that can be
 * quietly broken — a client that only syncs on user action looks perfectly fine
 * in every convergence test while feeling broken in daily use.
 *
 * The test is strict about "no action on the receiving side":
 *   • both pages are opened and left completely alone,
 *   • a change is made on device A only,
 *   • device B must show it, with no reload, no focus change, no click.
 *
 * It also checks the reverse direction, and that a delete propagates the same way.
 *
 * Usage:  node scripts/e2e-live-sync.mjs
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
const LOCAL_PORT = 18483;
const BASE = `http://127.0.0.1:${LOCAL_PORT}`;

/** How long a change may take to appear on the other device. */
const PROPAGATION_BUDGET_MS = 20_000;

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

/** Create a task on the first day, through the UI. */
async function createTask(page, title) {
  const day = page.locator('[data-date]').first();
  const addBtn = day.locator('button[aria-label^="Add a task"]');
  if (await addBtn.count()) await addBtn.first().click();
  else await day.locator('.minecal-day-body').dblclick({ position: { x: 40, y: 10 } });
  const composer = day.locator('input[placeholder="New task"]');
  await composer.waitFor({ timeout: 5000 });
  await composer.fill(title);
  await composer.press('Enter');
  await page.waitForTimeout(300);
}

/**
 * Wait until `page` shows a row containing `text`, without interacting with the
 * page in any way. Polling the DOM is not an "action" on the app; it does not
 * trigger a sync, focus change, or event the app listens to.
 */
async function appearsOn(page, text, budgetMs = PROPAGATION_BUDGET_MS) {
  const deadline = Date.now() + budgetMs;
  let last = 0;
  while (Date.now() < deadline) {
    last = await page.locator('.minecal-row-label', { hasText: text }).count();
    if (last > 0) return { found: true, elapsed: budgetMs - (deadline - Date.now()) };
    await page.waitForTimeout(200);
  }
  return { found: false, elapsed: budgetMs };
}

/** Wait until `page` no longer shows a row containing `text`. */
async function disappearsFrom(page, text, budgetMs = PROPAGATION_BUDGET_MS) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    const n = await page.locator('.minecal-row-label', { hasText: text }).count();
    if (n === 0) return { found: true, elapsed: budgetMs - (deadline - Date.now()) };
    await page.waitForTimeout(200);
  }
  return { found: false, elapsed: budgetMs };
}

async function main() {
  console.log(`MineCal live propagation against ${BASE}`);
  console.log(`(a change on one device must appear on the other within ${PROPAGATION_BUDGET_MS / 1000}s, untouched)`);

  const token = ssh(['sed -n "s/^MINECAL_TOKEN=//p" ~/Projects/minecal-server/.env']).stdout.trim();
  if (!token) throw new Error('could not read the token');

  const browser = await chromium.launch();
  const ctxA = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const ctxB = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  for (const ctx of [ctxA, ctxB]) {
    await ctx.addInitScript(([t]) => localStorage.setItem('minecal:token', t), [token]);
  }

  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  const errors = [];
  for (const [name, p] of [['A', pageA], ['B', pageB]]) {
    p.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
    p.on('console', (m) => m.type() === 'error' && errors.push(`${name}: ${m.text()}`));
  }

  // ---------------------------------------------------------------------
  section('both devices are open and left alone');
  // ---------------------------------------------------------------------
  await pageA.goto(BASE, { waitUntil: 'domcontentloaded' });
  await pageB.goto(BASE, { waitUntil: 'domcontentloaded' });
  await pageA.waitForSelector('[data-date]', { timeout: 20_000 });
  await pageB.waitForSelector('[data-date]', { timeout: 20_000 });

  // Both must have completed a first sync, otherwise the long-poll has not been
  // established and any later success proves nothing about live propagation.
  for (const [name, page] of [['A', pageA], ['B', pageB]]) {
    let settled = false;
    for (let i = 0; i < 60; i++) {
      const state = await page.evaluate(
        () => document.body.innerText.match(/(Synced|Offline|\d+\s*pending)/i)?.[0] ?? '',
      );
      if (/synced/i.test(state)) {
        settled = true;
        break;
      }
      await page.waitForTimeout(250);
    }
    check(`device ${name} completed its initial sync`, settled);
  }

  const beforeA = await pageA.locator('.minecal-row').count();
  const beforeB = await pageB.locator('.minecal-row').count();
  check('both devices start from the same state', beforeA === beforeB, `A=${beforeA} B=${beforeB}`);

  // ---------------------------------------------------------------------
  section('A → B, with no action taken on B');
  // ---------------------------------------------------------------------
  const forward = `live-a2b-${Date.now()}`;
  await createTask(pageA, forward);
  check('the task was created on A', (await pageA.locator('.minecal-row-label', { hasText: forward }).count()) > 0);

  const toB = await appearsOn(pageB, forward);
  check(
    'it appeared on B without B being touched',
    toB.found,
    toB.found ? `after ${(toB.elapsed / 1000).toFixed(1)}s` : `not within ${PROPAGATION_BUDGET_MS / 1000}s`,
  );

  // ---------------------------------------------------------------------
  section('B → A, with no action taken on A');
  // ---------------------------------------------------------------------
  const backward = `live-b2a-${Date.now()}`;
  await createTask(pageB, backward);
  check('the task was created on B', (await pageB.locator('.minecal-row-label', { hasText: backward }).count()) > 0);

  const toA = await appearsOn(pageA, backward);
  check(
    'it appeared on A without A being touched',
    toA.found,
    toA.found ? `after ${(toA.elapsed / 1000).toFixed(1)}s` : `not within ${PROPAGATION_BUDGET_MS / 1000}s`,
  );

  // ---------------------------------------------------------------------
  section('an edit propagates too, not just a create');
  // ---------------------------------------------------------------------
  const edited = `${forward} edited`;
  const rowA = pageA.locator('.minecal-row', { hasText: forward }).first();
  await rowA.locator('.minecal-row-label').click();
  await pageA.waitForSelector('[role="dialog"]', { timeout: 5000 });
  const titleBox = pageA.locator('[role="dialog"] textarea').first();
  await titleBox.fill(edited);
  await titleBox.blur();
  await pageA.waitForTimeout(400);
  await pageA.keyboard.press('Escape');

  const editSeen = await appearsOn(pageB, edited);
  check(
    'the renamed title reached B',
    editSeen.found,
    editSeen.found ? `after ${(editSeen.elapsed / 1000).toFixed(1)}s` : 'not seen',
  );

  // ---------------------------------------------------------------------
  section('a deletion propagates');
  // ---------------------------------------------------------------------
  const rowA2 = pageA.locator('.minecal-row', { hasText: edited }).first();
  await rowA2.locator('.minecal-row-label').click();
  await pageA.waitForSelector('[role="dialog"]', { timeout: 5000 });
  await pageA.locator('[role="dialog"] button', { hasText: /^Delete$/ }).first().click();
  await pageA.waitForTimeout(500);
  check('the task is gone from A', (await pageA.locator('.minecal-row-label', { hasText: edited }).count()) === 0);

  const gone = await disappearsFrom(pageB, edited);
  check(
    'it also disappeared from B',
    gone.found,
    gone.found ? `after ${(gone.elapsed / 1000).toFixed(1)}s` : 'still visible',
  );

  // ---------------------------------------------------------------------
  section('no console errors');
  // ---------------------------------------------------------------------
  check('neither device logged an error', errors.length === 0, errors.slice(0, 3).join(' | '));

  await browser.close();

  const failed = results.filter((r) => !r.ok);
  await mkdir(artifacts, { recursive: true });
  await writeFile(
    join(artifacts, 'e2e-live-sync.json'),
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
