/**
 * Verify the real product path over the public internet.
 *
 * Every other suite reaches the server through an SSH forward, which proves the
 * app works but not that the *deployed* path does. This one uses the public HTTPS
 * URL that a phone actually hits: Cloudflare's edge, the tunnel, TLS, and the
 * same-origin service worker that only installs on a secure origin.
 *
 * It runs in an iPhone viewport with touch enabled, because that is the client
 * this delivery is for and the desktop suites cannot stand in for it.
 *
 *   node scripts/e2e-public.mjs [https://calendar.example.com]
 *
 * Requires the tunnel to be up (`./deploy/setup-tunnel.sh`).
 */

import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium, devices } from 'playwright';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '..');
const artifacts = join(root, 'artifacts');

const BASE = process.argv[2] ?? process.env.MINECAL_PUBLIC_URL ?? 'https://calendar.example.com';
const SSH_HOST = process.env.MINECAL_SSH_HOST ?? 'your-server';

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  const mark = ok ? '\x1b[32m ok \x1b[0m' : '\x1b[31mFAIL\x1b[0m';
  console.log(`  ${mark} ${name}${detail ? ` — ${detail}` : ''}`);
  return ok;
}

async function main() {
  console.log(`MineCal over the public internet at ${BASE}\n`);

  const token = spawnSync(
    'ssh',
    ['-o', 'BatchMode=yes', SSH_HOST, 'sed -n "s/^MINECAL_TOKEN=//p" ~/Projects/minecal-server/.env'],
    { encoding: 'utf8' },
  ).stdout.trim();
  if (!token) throw new Error('could not read the token from the server');

  // ---------------------------------------------------------------- the edge
  console.log('the public endpoint');
  const health = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(20_000) });
  const body = await health.json();
  check('the public URL answers', health.ok, `HTTP ${health.status}`);
  check('it is MineCal', body.service === 'minecal', `version ${body.version}`);
  check('it is HTTPS', BASE.startsWith('https://'));

  for (const path of ['/', '/manifest.webmanifest', '/sw.js', '/icon-192.png']) {
    const res = await fetch(`${BASE}${path}`, { signal: AbortSignal.timeout(20_000) });
    check(`${path} is served publicly`, res.ok, `HTTP ${res.status}`);
  }

  const unauth = await fetch(`${BASE}/api/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deviceId: 'x', sinceSeq: 0, ops: [] }),
    signal: AbortSignal.timeout(20_000),
  });
  check('authentication is enforced at the edge', unauth.status === 401, `HTTP ${unauth.status}`);

  // ------------------------------------------------------------- a real phone
  console.log('\na phone over that URL');
  const browser = await chromium.launch();
  // iPhone 14 viewport, touch enabled, mobile user agent.
  const context = await browser.newContext({ ...devices['iPhone 14'] });
  await context.addInitScript(([t]) => localStorage.setItem('minecal:token', t), [token]);
  const page = await context.newPage();

  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await page.waitForSelector('[data-date]', { timeout: 40_000 });
  const columns = await page.locator('[data-date]').count();
  check('the week renders on a phone viewport', columns === 7, `${columns} columns`);

  // The service worker only installs on a secure origin, so this doubles as a
  // check that TLS is genuinely in place.
  let swState = null;
  for (let i = 0; i < 60; i++) {
    swState = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      return reg?.active?.state ?? null;
    });
    if (swState === 'activated') break;
    await page.waitForTimeout(300);
  }
  check('the service worker activates on the public origin', swState === 'activated', String(swState));

  const cached = await page.evaluate(async () => {
    const names = await caches.keys();
    const out = [];
    for (const n of names) {
      const cache = await caches.open(n);
      out.push(...(await cache.keys()).map((r) => new URL(r.url).pathname));
    }
    return out;
  });
  check(
    'the app is cached for offline use',
    cached.some((p) => p.includes('index-')) && cached.some((p) => p.endsWith('.css')),
    `${cached.length} entries`,
  );
  check('the API is not cached', !cached.some((p) => p.startsWith('/api/')));

  // Tap, not click: this is a touch device.
  const marker = `phone-${Date.now()}`;
  const day = page.locator('[data-date]').first();
  const addBtn = day.locator('button[aria-label^="Add a task"]');
  if (await addBtn.count()) await addBtn.first().tap();
  else await day.locator('.minecal-day-body').tap();
  const composer = day.locator('input[placeholder="New task"]');
  await composer.waitFor({ timeout: 8000 });
  await composer.fill(marker);
  await composer.press('Enter');
  await page.waitForTimeout(1500);
  check(
    'a task can be created by touching the screen',
    (await page.locator('.minecal-row-label', { hasText: marker }).count()) > 0,
  );

  // And it must reach the server through Cloudflare, not just the local cache.
  const stats = await fetch(`${BASE}/api/stats`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20_000),
  }).then((r) => r.json());
  check('the edit reached the server through Cloudflare', stats.lastSeq > 0, `lastSeq ${stats.lastSeq}`);

  // Reload to prove persistence and that the cached shell serves it.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-date]', { timeout: 30_000 });
  await page.waitForTimeout(1200);
  check(
    'the task survives a reload',
    (await page.locator('.minecal-row-label', { hasText: marker }).count()) > 0,
  );

  check('no page errors on the phone', errors.length === 0, errors.slice(0, 2).join(' | '));

  await browser.close();

  const failed = results.filter((r) => !r.ok);
  await mkdir(artifacts, { recursive: true });
  await writeFile(
    join(artifacts, 'e2e-public.json'),
    JSON.stringify({ base: BASE, results, passed: results.length - failed.length, failed: failed.length }, null, 2),
  );

  console.log(
    `\n${results.length - failed.length}/${results.length} checks passed` +
      (failed.length ? ` — FAILED: ${failed.map((f) => f.name).join(', ')}` : ''),
  );
  return failed.length;
}

let code = 1;
try {
  code = await main();
} catch (err) {
  console.error(`\n\x1b[31mfatal:\x1b[0m ${err.message}`);
}
process.exit(code === 0 ? 0 : 1);
