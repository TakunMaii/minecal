/**
 * End-to-end coverage of repeating-task occurrence semantics.
 *
 * This is the subtlest behaviour in the product and, until now, the least
 * verified. A repeating task is stored once as a rule; individual days can then
 * be ticked, dragged, or removed without touching the series. Those rules are
 * documented in the README and implemented in `recurrence.ts`, but the *UI* path
 * for them had only been unit tested — never driven through a browser against a
 * real server.
 *
 * The specific claims being checked, all of which a user would notice if broken:
 *
 *  1. Setting a weekly repeat makes the task appear on the same weekday in the
 *     following weeks, not just the current one.
 *  2. Ticking one occurrence does **not** tick the whole series.
 *  3. Dragging one occurrence moves only that day, leaving the rest alone.
 *  4. "Skip this day" removes one occurrence and leaves the others.
 *  5. The rule itself survives all of the above.
 *
 * Usage:  node scripts/e2e-recurrence.mjs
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
const LOCAL_PORT = 18480;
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

const rowByText = (page, text) =>
  page.locator('.minecal-row', { hasText: text }).first();

/** The visible week heading, used to detect which week is on screen. */
const heading = (page) => page.locator('header button').first().innerText();

/** Every date column currently on screen. */
const visibleDays = (page) =>
  page.locator('[data-date]').evaluateAll((els) => els.map((e) => e.getAttribute('data-date')));

/** How many rows with this text are drawn, across the whole week. */
const countRows = (page, text) => page.locator('.minecal-row', { hasText: text }).count();

/** Which visible date columns contain this text. */
async function daysShowing(page, text) {
  const days = await visibleDays(page);
  const out = [];
  for (const d of days) {
    const n = await page
      .locator(`[data-date="${d}"]`)
      .locator('.minecal-row', { hasText: text })
      .count();
    if (n > 0) out.push(d);
  }
  return out;
}

async function createTask(page, dayIndex, title) {
  const day = page.locator('[data-date]').nth(dayIndex);
  const addButton = day.locator('button[aria-label^="Add a task"]');
  if (await addButton.count()) await addButton.first().click();
  else await day.locator('.minecal-day-body').dblclick({ position: { x: 40, y: 30 } });
  const composer = day.locator('input[placeholder="New task"]');
  await composer.waitFor({ timeout: 5000 });
  await composer.fill(title);
  await composer.press('Enter');
  await page.waitForTimeout(500);
}

async function openCard(page, title) {
  await rowByText(page, title).locator('.minecal-row-label').click();
  await page.waitForSelector('[role="dialog"]', { timeout: 5000 });
  return page.locator('[role="dialog"]');
}

async function main() {
  console.log(`MineCal recurrence tests against the deployed server at ${BASE}`);

  const token = ssh(['sed -n "s/^MINECAL_TOKEN=//p" ~/Projects/minecal-server/.env']).stdout.trim();
  if (!token) throw new Error('could not read the token');

  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  await context.addInitScript(([t]) => localStorage.setItem('minecal:token', t), [token]);
  const page = await context.newPage();

  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-date]', { timeout: 20_000 });
  await page.waitForTimeout(800);

  const stamp = Date.now();
  const series = `weekly-${stamp}`;

  // A task on the first visible day, set to repeat every week on that weekday.
  const days = await visibleDays(page);
  await createTask(page, 0, series);
  check('created a task to repeat', (await countRows(page, series)) === 1, days[0]);

  let card = await openCard(page, series);
  const weekly = card.locator('button', { hasText: /^Weekly$/ });
  await weekly.first().click();
  await page.waitForTimeout(600);
  check(
    'the weekly rule was applied',
    (await card.locator('text=/Repeats:/').count()) > 0,
  );
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);

  // ---------------------------------------------------------------------
  section('the series expands into later weeks');
  // ---------------------------------------------------------------------
  const thisWeekDays = await daysShowing(page, series);
  check('it appears once in the current week', thisWeekDays.length === 1, thisWeekDays.join(','));

  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(700);
  const nextWeekHeading = await heading(page);
  const nextWeekDays = await daysShowing(page, series);
  check(
    'it appears in the following week',
    nextWeekDays.length === 1,
    `${nextWeekHeading}: ${nextWeekDays.join(',') || 'nothing'}`,
  );

  // The weekday must match: 7 days after the original occurrence.
  const originalDay = thisWeekDays[0];
  const expectedNext = nextWeekDays[0];
  if (originalDay && expectedNext) {
    const a = new Date(`${originalDay}T00:00:00Z`).getTime();
    const b = new Date(`${expectedNext}T00:00:00Z`).getTime();
    const deltaDays = Math.round((b - a) / 86_400_000);
    check('the following occurrence is exactly 7 days later', deltaDays === 7, `${deltaDays} days`);
  } else {
    check('the following occurrence is exactly 7 days later', false, 'no occurrence to compare');
  }

  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(600);
  check(
    'it appears again two weeks out',
    (await daysShowing(page, series)).length === 1,
  );

  // ---------------------------------------------------------------------
  section('ticking one occurrence leaves the series alone');
  // ---------------------------------------------------------------------
  // Go back to the current week.
  await page.keyboard.press('t');
  await page.waitForTimeout(700);

  const targetRow = rowByText(page, series);
  await targetRow.locator('[role="checkbox"]').first().click({ force: true });
  await page.waitForTimeout(600);

  const tickedOpacity = await targetRow.evaluate((el) => getComputedStyle(el).opacity);
  check('the occurrence now reads as done', Number(tickedOpacity) < 0.9, `opacity ${tickedOpacity}`);

  // Forward a week: that occurrence must be untouched.
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(700);
  const nextOpacity = await rowByText(page, series).evaluate((el) => getComputedStyle(el).opacity);
  check(
    'the next week is still open',
    Number(nextOpacity) > 0.9,
    `opacity ${nextOpacity}`,
  );

  // And back: the ticked one must still be ticked, i.e. the override persisted.
  await page.keyboard.press('ArrowLeft');
  await page.waitForTimeout(700);
  const backOpacity = await rowByText(page, series).evaluate((el) => getComputedStyle(el).opacity);
  check('the tick persisted', Number(backOpacity) < 0.9, `opacity ${backOpacity}`);

  // ---------------------------------------------------------------------
  section('dragging one occurrence');
  // ---------------------------------------------------------------------
  // Drag the occurrence to a different day within the same week.
  const beforeDrag = await daysShowing(page, series);
  const source = await rowByText(page, series).boundingBox();
  // Aim at the *body* of the target column. The column box starts with the day
  // heading, so dropping at a small offset from its top lands above the body and
  // the hit-tester correctly reports no target — an earlier version of this test
  // did exactly that and misread it as a product failure.
  const targetBody = await page
    .locator('[data-date]')
    .nth(3)
    .locator('.minecal-day-body')
    .boundingBox();
  if (source && targetBody) {
    const startX = source.x + source.width / 2;
    const startY = source.y + source.height / 2;
    const endX = targetBody.x + targetBody.width / 2;
    const endY = targetBody.y + 30;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) {
      await page.mouse.move(
        startX + ((endX - startX) * i) / 8,
        startY + ((endY - startY) * i) / 8,
      );
      await page.waitForTimeout(30);
    }
    await page.mouse.up();
    await page.waitForTimeout(700);
  }
  const afterDrag = await daysShowing(page, series);
  check(
    'the occurrence moved to a different day',
    afterDrag.length === 1 && afterDrag[0] !== beforeDrag[0],
    `${beforeDrag.join(',')} -> ${afterDrag.join(',')}`,
  );
  check('it did not duplicate', afterDrag.length === 1, `${afterDrag.length} rows`);

  // The tick from earlier must have survived the drag. This is the data-loss
  // bug found in this round: an override is merged as a whole object, so writing
  // `movedTo` over `{completed:true}` erased the tick.
  const afterDragTicked = await rowByText(page, series).evaluate((el) =>
    Number(getComputedStyle(el).opacity),
  );
  check(
    'the earlier tick survived the drag',
    afterDragTicked < 0.9,
    `opacity ${afterDragTicked}`,
  );

  // The series must still fire next week.
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(700);
  check(
    'the series still fires after the move',
    (await daysShowing(page, series)).length === 1,
  );

  // ---------------------------------------------------------------------
  section('skipping one occurrence');
  // ---------------------------------------------------------------------
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(600);
  const beforeSkip = await daysShowing(page, series);
  check('an occurrence exists to skip', beforeSkip.length === 1, beforeSkip.join(','));

  card = await openCard(page, series);
  const skipBtn = card.locator('button', { hasText: /skip this day/i });
  check('the card offers "skip this day"', (await skipBtn.count()) > 0);
  await skipBtn.first().click();
  await page.waitForTimeout(700);

  check(
    'the skipped occurrence is gone',
    (await daysShowing(page, series)).length === 0,
  );

  // The following week must be unaffected.
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(700);
  check(
    'the series survives the skip',
    (await daysShowing(page, series)).length === 1,
  );

  // ---------------------------------------------------------------------
  section('editing the rule itself');
  // ---------------------------------------------------------------------
  card = await openCard(page, series);
  await card.locator('button', { hasText: /edit rule/i }).first().click();
  await page.waitForTimeout(400);
  const intervalInput = card.locator('input[type="number"]');
  const hasEditor = (await intervalInput.count()) > 0;
  check('the advanced rule editor opens', hasEditor);

  if (hasEditor) {
    await intervalInput.first().fill('2');
    await intervalInput.first().blur();
    await page.waitForTimeout(600);

    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);

    // With an interval of 2 the series fires every other week. Rather than
    // assuming which week we are on after the navigation above, walk forward and
    // check the pattern: exactly one of each two consecutive weeks has it.
    await page.locator('body').click({ position: { x: 5, y: 5 } });

    const pattern = [];
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(650);
      pattern.push((await daysShowing(page, series)).length > 0 ? 1 : 0);
    }

    // Every adjacent pair must differ, which is what "every other week" means.
    const alternates =
      pattern.length === 4 &&
      pattern.every((v, i) => (i === 0 ? true : v !== pattern[i - 1]));
    check(
      'a biweekly rule alternates week by week',
      alternates,
      `weeks: ${pattern.join(',')}`,
    );
    check(
      'it still fires, just half as often',
      pattern.reduce((a, b) => a + b, 0) >= 1 && pattern.reduce((a, b) => a + b, 0) <= 3,
      `${pattern.reduce((a, b) => a + b, 0)} of 4 weeks`,
    );
  }

  // ---------------------------------------------------------------------
  section('no console errors');
  // ---------------------------------------------------------------------
  check('the whole session produced no console errors', errors.length === 0, errors.slice(0, 3).join(' | '));

  await browser.close();

  const failed = results.filter((r) => !r.ok);
  await mkdir(artifacts, { recursive: true });
  await writeFile(
    join(artifacts, 'e2e-recurrence.json'),
    JSON.stringify(
      { base: BASE, results, passed: results.length - failed.length, failed: failed.length },
      null,
      2,
    ),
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
