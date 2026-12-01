#!/usr/bin/env node
/**
 * Capture UI screenshots for the README.
 *
 * Runs the built frontend against a **stub server** seeded with invented data, so
 * nothing from a real deployment can end up in the images. That matters: an
 * earlier set of screenshots was taken against a live server and had to be
 * discarded because it could contain real tasks.
 *
 * The stub is the same one `visual-check.mjs` uses, and the seed data is the same
 * invented week — "Morning standup", "Buy oat milk" — so the two stay consistent.
 *
 * Output: docs/screenshots/*.png
 *
 * Usage:  node scripts/make-screenshots.mjs
 */

import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '..');
const dist = join(root, 'packages', 'app', 'dist');
const outDir = join(root, 'docs', 'screenshots');

if (!existsSync(dist)) {
  console.error(`No build at ${dist}. Run: ./scripts/npmw.sh run build -w @minecal/app`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Invented data. Nothing here comes from a real deployment.
// ---------------------------------------------------------------------------

/** Build one task-creation op. */
function task(title, date, extra = {}) {
  return {
    opId: `seed-${title.replace(/\W+/g, '-').toLowerCase()}`,
    deviceId: 'demo',
    entity: 'task',
    entityId: `demo-${title.replace(/\W+/g, '-').toLowerCase()}`,
    ts: 1_700_000_000_000 + Math.floor(Math.random() * 1000),
    fields: {
      title,
      notes: '',
      completed: false,
      date,
      time: null,
      color: null,
      recurrence: null,
      sortOrder: 1024,
      deletedAt: null,
      ...extra,
    },
  };
}

const ops = [
  // A week that shows off every visual state: colours, a time, a note, a
  // completed task, a repeating task, and subtask progress.
  task('Morning standup', '2026-11-30', { time: '09:30', color: 'cornflower' }),
  task('Draft the quarterly plan', '2026-11-30', { notes: 'Cover hiring and budget.' }),
  task('Buy oat milk', '2026-11-30', { completed: true }),
  task('Dentist at 15:15', '2026-11-30', { time: '15:15', color: 'pink' }),

  task('Team sync', '2026-12-01', { time: '14:00', color: 'mango' }),
  task('Review pull requests', '2026-12-01'),

  task('Write the migration guide', '2026-12-02'),

  task('Deep work: sync engine', '2026-12-03', { color: 'greenish' }),
  task('Weekly review', '2026-12-03', {
    recurrence: { freq: 'weekly', interval: 1, byWeekday: [4], until: null },
  }),

  task('Call the bank', '2026-12-04'),

  // Someday: undated, so the chip layout is visible.
  task('Read "Thinking in Systems"'),
  task('Plan the spring trip'),
  task('Fix the leaking tap', { color: 'yellowish' }),

  // A few in other months, so the month and year views are not empty.
  task('Renew the domain', '2026-12-18'),
  task('Holiday dinner', '2026-12-25', { color: 'pink' }),
  task('New year planning', '2027-01-05'),
  task('Spring clean', '2026-04-12'),
  task('Summer trip', '2026-07-20', { color: 'greenish' }),
];

const seq = ops.length;

// ---------------------------------------------------------------------------
// Stub server
// ---------------------------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json',
};

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');

  if (url.pathname.startsWith('/api/')) {
    if (url.pathname === '/api/sync' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        let sinceSeq = 0;
        try {
          sinceSeq = JSON.parse(body).sinceSeq ?? 0;
        } catch {
          /* defaults are fine */
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ops: ops.slice(sinceSeq).map((o, i) => ({ ...o, seq: sinceSeq + i + 1 })),
            lastSeq: seq,
            acked: [],
            serverTime: Date.now(),
            generation: 1,
          }),
        );
      });
      return;
    }
    if (url.pathname === '/api/wait') {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ lastSeq: seq, changed: false, time: Date.now() }));
      }, 200);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, ops: seq, lastSeq: seq, generation: 1 }));
    return;
  }

  const path = url.pathname === '/' ? '/index.html' : url.pathname;
  const file = join(dist, path);
  if (!file.startsWith(dist)) {
    res.writeHead(403).end();
    return;
  }
  readFile(file)
    .then((data) => {
      res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
      res.end(data);
    })
    .catch(() => {
      readFile(join(dist, 'index.html'))
        .then((data) => {
          res.writeHead(200, { 'content-type': MIME['.html'] });
          res.end(data);
        })
        .catch(() => res.writeHead(404).end());
    });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

await mkdir(outDir, { recursive: true });

const browser = await chromium.launch();

/** Load the app, switch to a view, and capture it. */
async function shoot(name, { viewport, theme, view = null, before = null }) {
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 2,
    colorScheme: theme,
  });
  // A token must exist or the client never calls the stub server.
  await context.addInitScript(
    ([mode]) => {
      localStorage.setItem('minecal:token', 'demo-token-not-a-real-credential');
      localStorage.setItem('minecal:colorMode', mode);
      localStorage.setItem('minecal:deviceId', 'demo-device');
    },
    [theme],
  );

  const page = await context.newPage();
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-date]', { timeout: 20_000 });
  await page.waitForTimeout(900);

  if (view) {
    await page.locator('[aria-label="Calendar view"] button', { hasText: view }).click();
    await page.waitForTimeout(800);
  }
  if (before) await before(page);
  await page.waitForTimeout(400);

  const path = join(outDir, `${name}.png`);
  await page.screenshot({ path });
  console.log(`  ${name.padEnd(14)} ${viewport.width}x${viewport.height}`);
  await context.close();
}

const desktop = { width: 1440, height: 900 };
const phone = { width: 390, height: 844 };

console.log('Capturing screenshots from invented data:');
await shoot('week-light', { viewport: desktop, theme: 'light' });
await shoot('week-dark', { viewport: desktop, theme: 'dark' });
await shoot('month', { viewport: desktop, theme: 'light', view: 'Month' });
await shoot('year', { viewport: desktop, theme: 'light', view: 'Year' });
await shoot('task-card', {
  viewport: desktop,
  theme: 'light',
  before: async (page) => {
    await page.locator('.minecal-row-label').first().click();
    await page.waitForSelector('[role="dialog"]', { timeout: 5000 }).catch(() => {});
  },
});
await shoot('phone', { viewport: phone, theme: 'light' });

await browser.close();
server.close();
console.log(`\nWritten to ${outDir}`);
