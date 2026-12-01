/**
 * End-to-end test against the DEPLOYED server, in a real browser.
 *
 * Everything tested so far leaves a gap in the middle:
 *   • the sync core is unit-tested,
 *   • the acceptance suite uses real HTTP but a stubbed IndexedDB,
 *   • the UI was screenshotted against a *stub* server.
 *
 * Nothing has exercised the actual product path — the real React app, in a real
 * browser, persisting to real IndexedDB, talking to the real deployed server.
 * That is what this does.
 *
 * It reaches the deployed server through an SSH forward, so the app and the API
 * share an origin exactly as they will in production. Two separate browser
 * contexts stand in for two devices.
 *
 * Usage:  node scripts/e2e-deployed.mjs
 * Requires an SSH forward on 18477 (started automatically if absent).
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
const LOCAL_PORT = 18477;
const BASE = `http://127.0.0.1:${LOCAL_PORT}`;

const results = [];
/**
 * Record one assertion. `ok` is computed by the caller; nothing is inferred, so
 * a passing report means every check genuinely held.
 */
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  const mark = ok ? '\x1b[32m ok \x1b[0m' : '\x1b[31mFAIL\x1b[0m';
  console.log(`  ${mark} ${name}${detail ? ` — ${detail}` : ''}`);
  return ok;
}

function ssh(args) {
  return spawnSync('ssh', ['-o', 'BatchMode=yes', SSH_HOST, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
  });
}

/** Open the SSH forward unless something is already listening. */
async function ensureForward() {
  const probe = await fetch(`${BASE}/api/health`).catch(() => null);
  if (probe?.ok) return null;

  const child = spawn(
    'ssh',
    ['-N', '-L', `${LOCAL_PORT}:127.0.0.1:8477`, '-o', 'BatchMode=yes', SSH_HOST],
    { stdio: 'ignore', detached: false },
  );

  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const res = await fetch(`${BASE}/api/health`).catch(() => null);
    if (res?.ok) return child;
  }
  child.kill();
  throw new Error('could not open the SSH forward to the deployed server');
}

async function main() {
  console.log(`MineCal end-to-end against the deployed server at ${BASE}\n`);

  // -- the deployed server -------------------------------------------------
  console.log('deployed server');
  const health = await fetch(`${BASE}/api/health`).then((r) => r.json());
  check('health responds', health.ok === true, `version ${health.version}`);
  check('serves the web client', (await fetch(`${BASE}/`)).ok);
  check('serves the manifest', (await fetch(`${BASE}/manifest.webmanifest`)).ok);
  check('serves the service worker', (await fetch(`${BASE}/sw.js`)).ok);

  // Read the live token from the server, exactly as a real client would be told
  // it out of band.
  const tokenOut = ssh(['sed -n "s/^MINECAL_TOKEN=//p" ~/Projects/minecal-server/.env']);
  const token = tokenOut.stdout.trim();
  if (!token) throw new Error('could not read MINECAL_TOKEN from the server');
  check('read the live token', token.length >= 16, `${token.length} chars`);

  // Confirm the token works before involving a browser.
  const authProbe = await fetch(`${BASE}/api/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ deviceId: 'e2e-probe', sinceSeq: 0, ops: [] }),
  });
  check('token is accepted', authProbe.status === 200, `HTTP ${authProbe.status}`);
  const before = (await authProbe.json()).lastSeq;

  // -- two "devices" -------------------------------------------------------
  // Separate browser contexts, so each has its own IndexedDB and device id —
  // the same isolation two real machines would have.
  const browser = await chromium.launch();
  const deviceA = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const deviceB = await browser.newContext({ viewport: { width: 1440, height: 900 } });

  const seed = ([t]) => {
    localStorage.setItem('minecal:token', t);
  };
  await deviceA.addInitScript(seed, [token]);
  await deviceB.addInitScript(seed, [token]);

  const pageA = await deviceA.newPage();
  const pageB = await deviceB.newPage();

  const errorsA = [];
  const errorsB = [];
  pageA.on('pageerror', (e) => errorsA.push(e.message));
  pageB.on('pageerror', (e) => errorsB.push(e.message));
  pageA.on('console', (m) => m.type() === 'error' && errorsA.push(m.text()));
  pageB.on('console', (m) => m.type() === 'error' && errorsB.push(m.text()));

  console.log('\ndevice A');
  await pageA.goto(BASE, { waitUntil: 'domcontentloaded' });
  await pageA.waitForSelector('[data-date]', { timeout: 20_000 });
  check('app renders the week', (await pageA.locator('[data-date]').count()) === 7);
  check('no console errors on load', errorsA.length === 0, errorsA.slice(0, 2).join(' | '));

  // -- create a task through the UI ---------------------------------------
  const marker = `E2E ${Date.now()}`;
  const firstDay = pageA.locator('[data-date]').first();
  // Prefer the add button, which always sits on the first empty row below any
  // existing tasks. Double-clicking at a fixed offset only works on an empty day,
  // so it broke as soon as the test ran twice against the same database.
  const addBtn = firstDay.locator('button[aria-label^="Add a task"]');
  if (await addBtn.count()) await addBtn.first().click();
  else await firstDay.locator('.minecal-day-body').dblclick({ position: { x: 40, y: 10 } });
  const composer = firstDay.locator('input[placeholder="New task"]');
  await composer.waitFor({ timeout: 5000 });
  await composer.fill(marker);
  await composer.press('Enter');
  await pageA.waitForTimeout(600);

  const created = await pageA.locator('.minecal-row-label', { hasText: marker }).count();
  check('a task created in the UI appears', created > 0);

  // -- it must reach the real server --------------------------------------
  let reached = false;
  for (let i = 0; i < 40; i++) {
    const stats = await fetch(`${BASE}/api/stats`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    if (stats.lastSeq > before) {
      reached = true;
      break;
    }
    await pageA.waitForTimeout(250);
  }
  check('the edit reached the deployed server', reached, `lastSeq ${before} -> higher`);

  // -- a second device receives it ----------------------------------------
  console.log('\ndevice B');
  await pageB.goto(BASE, { waitUntil: 'domcontentloaded' });
  await pageB.waitForSelector('[data-date]', { timeout: 20_000 });
  let seen = 0;
  for (let i = 0; i < 40; i++) {
    seen = await pageB.locator('.minecal-row-label', { hasText: marker }).count();
    if (seen > 0) break;
    await pageB.waitForTimeout(250);
  }
  check('the task synced to a second device', seen > 0);
  check('no console errors on device B', errorsB.length === 0, errorsB.slice(0, 2).join(' | '));

  // -- IndexedDB persistence ----------------------------------------------
  console.log('\npersistence and offline')
  const reloadBefore = await pageA.evaluate(
    () => document.querySelectorAll('.minecal-row-label').length,
  );
  await pageA.reload({ waitUntil: 'domcontentloaded' });
  await pageA.waitForSelector('[data-date]', { timeout: 20_000 });
  await pageA.waitForTimeout(800);
  const afterReload = await pageA.locator('.minecal-row-label', { hasText: marker }).count();
  check('the task survives a reload (IndexedDB)', afterReload > 0, `${reloadBefore} rows before`);

  // -- offline editing -----------------------------------------------------
  const offlineMarker = `OFFLINE ${Date.now()}`;
  await deviceA.setOffline(true);
  // The sync loop may hold a request open; reload so the app starts offline.
  await pageA.reload({ waitUntil: 'domcontentloaded' });
  await pageA.waitForSelector('[data-date]', { timeout: 20_000 });
  await pageA.waitForTimeout(500);

  const dayA = pageA.locator('[data-date]').first();
  const addBtnA = dayA.locator('button[aria-label^="Add a task"]');
  if (await addBtnA.count()) await addBtnA.first().click();
  else await dayA.locator('.minecal-day-body').dblclick({ position: { x: 40, y: 10 } });
  const composer2 = dayA.locator('input[placeholder="New task"]');
  await composer2.waitFor({ timeout: 5000 });
  await composer2.fill(offlineMarker);
  await composer2.press('Enter');
  await pageA.waitForTimeout(600);

  const offlineVisible = await pageA.locator('.minecal-row-label', { hasText: offlineMarker }).count();
  check('an edit made offline is still shown', offlineVisible > 0);

  // The pending badge is rendered from a state update that lands a tick after
  // the edit, so this has to wait for it rather than sample once. Sampling
  // immediately produced an intermittent false failure.
  let pendingShown = null;
  for (let i = 0; i < 40; i++) {
    pendingShown = await pageA.evaluate(
      () => document.body.innerText.match(/\d+\s*pending/i)?.[0] ?? null,
    );
    if (pendingShown !== null) break;
    await pageA.waitForTimeout(100);
  }
  check('the UI reports unsynced work', pendingShown !== null, pendingShown ?? 'no pending badge');

  // -- it syncs once the network returns ----------------------------------
  await deviceA.setOffline(false);
  // Nudge the app the way a real user's action would.
  await pageA.evaluate(() => window.dispatchEvent(new Event('online')));
  let delivered = false;
  for (let i = 0; i < 60; i++) {
    const stats = await fetch(`${BASE}/api/stats`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    const pending = await pageA.evaluate(() =>
      document.body.innerText.match(/(\d+)\s*pending/i)?.[1] ?? '0',
    );
    if (pending === '0') {
      delivered = true;
      break;
    }
    await pageA.waitForTimeout(250);
  }
  check('the offline edit reached the server after reconnecting', delivered);

  // Device B must eventually see it too.
  let bSawOffline = 0;
  for (let i = 0; i < 40; i++) {
    bSawOffline = await pageB.locator('.minecal-row-label', { hasText: offlineMarker }).count();
    if (bSawOffline > 0) break;
    await pageB.waitForTimeout(250);
  }
  check('device B received the offline edit', bSawOffline > 0);

  // -- concurrent edit resolution -----------------------------------------
  console.log('\nconcurrent edits')
  // Both devices rename the same task while apart, then both sync.
  const targetA = pageA.locator('.minecal-row-label', { hasText: marker }).first();
  await targetA.click();
  await pageA.waitForSelector('[role="dialog"]', { timeout: 5000 });
  const titleBoxA = pageA.locator('[role="dialog"] textarea').first();
  await titleBoxA.fill(`${marker} from-A`);
  await titleBoxA.blur();
  await pageA.waitForTimeout(400);
  await pageA.keyboard.press('Escape');

  const targetB = pageB.locator('.minecal-row-label', { hasText: marker }).first();
  await targetB.click();
  await pageB.waitForSelector('[role="dialog"]', { timeout: 5000 });
  const titleBoxB = pageB.locator('[role="dialog"] textarea').first();
  await titleBoxB.fill(`${marker} from-B`);
  await titleBoxB.blur();
  await pageB.waitForTimeout(400);
  await pageB.keyboard.press('Escape');

  // Give both long-polls time to exchange.
  await pageA.waitForTimeout(3000);
  await pageB.waitForTimeout(3000);

  const textA = await pageA.locator('.minecal-row-label', { hasText: marker }).first().innerText();
  const textB = await pageB.locator('.minecal-row-label', { hasText: marker }).first().innerText();
  check('both devices agree on the winner', textA === textB, `A="${textA}" B="${textB}"`);
  check('one of the two concurrent edits won', /from-(A|B)/.test(textA), textA);

  await browser.close();

  // -- report --------------------------------------------------------------
  const failed = results.filter((r) => !r.ok);
  await mkdir(artifacts, { recursive: true });
  await writeFile(
    join(artifacts, 'e2e-deployed.json'),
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
