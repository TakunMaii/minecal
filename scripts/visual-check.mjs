/**
 * Visual verification.
 *
 * Renders the real built app in a headless browser against a stub sync server,
 * seeds it with representative data, and screenshots the result. This is how the
 * week view's fidelity is checked against the design tokens — reading the CSS is
 * not the same as seeing the thing.
 *
 * Run with:  node scripts/visual-check.mjs
 *
 * It starts a static server for `packages/app/dist` plus a stub `/api`, so the
 * app runs exactly as it would in production minus the real backend.
 */

import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '..');
const dist = join(root, 'packages', 'app', 'dist');
const shots = join(root, 'artifacts', 'screenshots');

if (!existsSync(dist)) {
  console.error(`No build found at ${dist}. Run: ./scripts/npmw.sh run build -w @minecal/app`);
  process.exit(1);
}

const TOKEN = 'visual-check-token';

/**
 * A stub server implementing just enough of the sync protocol for the app to
 * start, plus a seeded op log so there is something to look at.
 */
const ops = [];
let seq = 0;

/**
 * When true, the stub reports an empty log — used for the empty-state scenario.
 *
 * This exists because the seeded scenarios hid a real bug: with no tasks at all
 * the day columns collapsed to the height of their heading, leaving a
 * zero-height click target, so the first task could never be created. Every
 * screenshot had data in it, so nothing noticed.
 */
let serveEmpty = false;

function buildSeedOps() {
  const now = Date.now();
  let clock = now * 1024;
  const next = () => ++clock;
  const device = 'visual-seed';
  const out = [];

  const task = (title, date, extra = {}) => {
    const id = crypto.randomUUID();
    out.push({
      opId: crypto.randomUUID(),
      deviceId: device,
      entity: 'task',
      entityId: id,
      ts: next(),
      fields: {
        title, notes: '', completed: false, date, time: null, color: null,
        recurrence: null, sortOrder: 1024, deletedAt: null, ...extra,
      },
    });
    return id;
  };

  // A week that shows off every visual state at once.
  const monday = '2026-11-30';
  task('Morning standup', monday, { time: '09:30', color: 'cornflower' });
  task('Draft the quarterly plan', monday, { notes: 'Cover hiring and budget.' });
  task('Buy oat milk', monday, { completed: true });
  task('Dentist at 15:15', monday, { time: '15:15', color: 'pink' });

  task('Team sync', '2026-12-01', { time: '14:00', color: 'mango' });
  task('Review pull requests', '2026-12-01');

  task('Write the migration guide', '2026-12-02');

  task('Deep work: sync engine', '2026-12-03', { color: 'greenish' });
  task('Weekly review', '2026-12-03', {
    // A repeating task, to prove the series glyph and expansion render.
    recurrence: { freq: 'weekly', interval: 1, byWeekday: [4], until: null },
  });

  task('Call the bank', '2026-12-04');

  // Someday: undated.
  task('Read "Thinking in Systems"');
  task('Plan the spring trip');
  task('Fix the leaking tap', { color: 'yellowish' });

  return out;
}

ops.push(...buildSeedOps());
seq = ops.length;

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

  // -- stub API ------------------------------------------------------------
  if (url.pathname.startsWith('/api/')) {
    if (url.pathname === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'minecal', ops: ops.length, lastSeq: seq }));
      return;
    }
    if (url.pathname === '/api/sync' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        let parsed = { sinceSeq: 0, ops: [] };
        try {
          parsed = JSON.parse(body);
        } catch {
          /* fall through to the defaults */
        }
        const acked = [];
        for (const op of parsed.ops ?? []) {
          if (!ops.some((o) => o.opId === op.opId)) {
            ops.push(op);
            seq += 1;
          }
          acked.push(op.opId);
        }
        const visible = serveEmpty ? [] : ops;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ops: visible.slice(parsed.sinceSeq ?? 0),
            lastSeq: visible.length,
            acked,
            serverTime: Date.now(),
            generation: 1,
          }),
        );
      });
      return;
    }
    if (url.pathname === '/api/wait') {
      // The real endpoint holds the connection open. Resolving immediately keeps
      // the page from ever reaching "networkidle", so answer after a short delay
      // instead — enough to look like a poll, not enough to stall the harness.
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ lastSeq: seq, changed: false, time: Date.now() }));
      }, 250);
      return;
    }
    res.writeHead(404).end('{}');
    return;
  }

  // -- static files --------------------------------------------------------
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
      // Single-page app fallback.
      readFile(join(dist, 'index.html'))
        .then((data) => {
          res.writeHead(200, { 'content-type': MIME['.html'] });
          res.end(data);
        })
        .catch(() => res.writeHead(404).end());
    });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

await mkdir(shots, { recursive: true });

const browser = await chromium.launch();
const results = [];

/**
 * Render one scenario. `configure` runs after the app has loaded its origin but
 * before the app boots, which is how the token and theme get injected.
 */
async function capture(name, { viewport, theme, prepare, beforeLoad, afterLoad, assert }) {
  if (beforeLoad) beforeLoad();
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 2,
    colorScheme: theme === 'dark' ? 'dark' : 'light',
  });
  const page = await context.newPage();

  const problems = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') problems.push(`console: ${msg.text()}`);
  });
  page.on('pageerror', (err) => problems.push(`pageerror: ${err.message}`));

  // Seed credentials before any app script runs.
  await page.addInitScript(
    ([token, mode]) => {
      localStorage.setItem('minecal:token', token);
      localStorage.setItem('minecal:colorMode', mode);
      localStorage.setItem('minecal:deviceId', 'visual-check');
    },
    [TOKEN, theme === 'dark' ? 'dark' : 'light'],
  );

  // `domcontentloaded` rather than `networkidle`: the app long-polls, so the
  // network is never genuinely idle.
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  // The week must have rendered before the shot means anything.
  await page.waitForSelector('[data-date]', { timeout: 15_000 }).catch(() => {});
  // Give the seed data a moment to arrive from the stub server and paint.
  await page.waitForFunction(
    () => document.querySelectorAll('.minecal-row').length > 0,
    { timeout: 10_000 },
  ).catch(() => {});
  if (prepare) await prepare(page);
  await page.waitForTimeout(400);

  const path = join(shots, `${name}.png`);
  await page.screenshot({ path });

  // Collect measurable facts so the check is not purely visual. Geometry is read
  // from the DOM because it is exact; the pixel analysis covers colour and
  // rendering, which the DOM cannot report.
  const facts = await page.evaluate(() => {
    const rect = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    };

    const dayEls = [...document.querySelectorAll('[data-date]')];
    const rows = [...document.querySelectorAll('.minecal-row')];
    const firstLabel = document.querySelector('.minecal-row-label');

    // Column geometry: positions and the gaps between them.
    const dayRects = dayEls.map(rect);
    const gaps = [];
    for (let i = 1; i < dayRects.length; i++) {
      const prev = dayRects[i - 1];
      const cur = dayRects[i];
      if (prev && cur) gaps.push(Math.round(cur.x - (prev.x + prev.w)));
    }

    // Does the grid overflow its container horizontally?
    const grid = document.querySelector('.minecal-week');
    const gridRect = rect(grid);
    const overflowX = grid ? grid.scrollWidth - grid.clientWidth : null;

    const weekGrid = document.querySelector('.minecal-week');
    return {
      viewport: { w: window.innerWidth, h: window.innerHeight },
      columns: dayEls.length,
      columnRects: dayRects.map((r) => (r ? { x: r.x, w: r.w } : null)),
      columnGaps: gaps,
      gridRect,
      gridScrollOverflow: overflowX,
      gridComputedColumns: weekGrid ? getComputedStyle(weekGrid).gridTemplateColumns : null,
      rowCount: rows.length,
      rowHeight: rows[0] ? getComputedStyle(rows[0]).height : null,
      labelRadius: firstLabel ? getComputedStyle(firstLabel).borderRadius : null,
      labelFontSize: firstLabel ? getComputedStyle(firstLabel).fontSize : null,
      labelBackground: firstLabel ? getComputedStyle(firstLabel).backgroundColor : null,
      theme: document.documentElement.dataset.theme,
      accent: getComputedStyle(document.documentElement).getPropertyValue('--primary-accent').trim(),
      monthHeading: document.querySelector('header button')?.textContent ?? null,
      // The week view body, used to confirm the ruled-paper background is set.
      dayBodyBackgroundImage: (() => {
        const b = document.querySelector('.minecal-day-body');
        return b ? getComputedStyle(b).backgroundImage.slice(0, 70) : null;
      })(),
      horizontalScroll:
        document.documentElement.scrollWidth > document.documentElement.clientWidth,
      dialogOpen: document.querySelector('[role="dialog"]') !== null,
      // Height of each day's clickable area. Used by the empty-state scenario.
      dayBodyHeights: [...document.querySelectorAll('.minecal-day-body')].map((el) =>
        Math.round(el.getBoundingClientRect().height),
      ),
      weekGridHeight: (() => {
        const g = document.querySelector('.minecal-week');
        return g ? Math.round(g.getBoundingClientRect().height) : null;
      })(),
    };
  });

  // Scenario-specific assertions run against the measured facts, so a check can
  // be about structure rather than only about colour.
  if (assert) problems.push(...assert(facts));
  if (afterLoad) afterLoad();

  results.push({ name, path, facts, problems });
  await context.close();
}

// The three views that matter: desktop light, desktop dark, and phone.
await capture('week-light', { viewport: { width: 1440, height: 900 }, theme: 'light' });
await capture('week-dark', { viewport: { width: 1440, height: 900 }, theme: 'dark' });
await capture('phone-light', { viewport: { width: 390, height: 844 }, theme: 'light' });

// The empty state. This is the scenario that catches a collapsed layout: with
// no data at all, every day column must still present a full page of ruled paper
// to click into. It is checked for height, not just for looking plausible.
await capture('empty-week', {
  viewport: { width: 1440, height: 900 },
  theme: 'light',
  beforeLoad: () => {
    serveEmpty = true;
  },
  afterLoad: () => {
    serveEmpty = false;
  },
  assert: (facts) => {
    const problems = [];
    if (facts.rowCount !== 0) problems.push(`expected no rows, found ${facts.rowCount}`);
    const heights = facts.dayBodyHeights ?? [];
    if (heights.length !== 7) {
      problems.push(`expected 7 day bodies, found ${heights.length}`);
    } else if (Math.min(...heights) < 120) {
      problems.push(
        `a day body is only ${Math.min(...heights)}px tall; an empty week must still be clickable`,
      );
    }
    return problems;
  },
});

// The task card, which is the densest piece of UI. The row label carries a click
// handler that opens the card; a plain click is enough because no drag occurs.
await capture('task-card', {
  viewport: { width: 1440, height: 900 },
  theme: 'light',
  prepare: async (page) => {
    const label = page.locator('.minecal-row-label').first();
    await label.click({ force: true });
    await page.waitForSelector('[role="dialog"]', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(200);
  },
});

// Search overlay.
await capture('search', {
  viewport: { width: 1440, height: 900 },
  theme: 'light',
  prepare: async (page) => {
    await page.keyboard.press('Control+f');
    await page.waitForTimeout(200);
    await page.keyboard.type('plan');
    await page.waitForTimeout(200);
  },
});

await browser.close();
server.close();

await writeFile(
  join(root, 'artifacts', 'visual-report.json'),
  JSON.stringify(results, null, 2),
);

for (const r of results) {
  console.log(`\n=== ${r.name} → ${r.path}`);
  console.log(JSON.stringify(r.facts, null, 2));
  if (r.problems.length > 0) {
    console.log('PROBLEMS:');
    for (const p of r.problems) console.log(`  - ${p}`);
  } else {
    console.log('no console errors');
  }
}
