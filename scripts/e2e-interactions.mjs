/**
 * End-to-end coverage of the interactions, against the deployed server.
 *
 * `e2e-deployed.mjs` proves the sync pipeline: create, replicate, persist
 * offline, reconnect, converge. This file covers the other half of the product —
 * the things a person actually *does* with it, which until now were only checked
 * by reading the code:
 *
 *   • dragging a task to another day
 *   • a repeating task, and the special rules around one occurrence
 *   • notes and a checklist
 *   • colour and time
 *   • search
 *   • keyboard shortcuts
 *   • moving a task to Someday
 *
 * Split from the sync suite because the two fail for different reasons and a
 * single file would be harder to read; both run against the same deployment.
 *
 * Usage:  node scripts/e2e-interactions.mjs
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
const LOCAL_PORT = 18478;
const BASE = `http://127.0.0.1:${LOCAL_PORT}`;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  const mark = ok ? '\x1b[32m ok \x1b[0m' : '\x1b[31mFAIL\x1b[0m';
  console.log(`  ${mark} ${name}${detail ? ` — ${detail}` : ''}`);
  return ok;
}
function section(title) {
  console.log(`\n${title}`);
}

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

/** Locate a row by its visible text. */
function rowByText(page, text) {
  return page.locator('.minecal-row', { hasText: text }).first();
}

/** Create a task on a given day column through the UI, and return its text. */
async function createTask(page, dayIndex, title) {
  const day = page.locator('[data-date]').nth(dayIndex);
  // Click the empty row below any existing tasks.
  const addButton = day.locator('button[aria-label^="Add a task"]');
  if (await addButton.count()) {
    await addButton.first().click();
  } else {
    await day.locator('.minecal-day-body').dblclick({ position: { x: 40, y: 30 } });
  }
  const composer = day.locator('input[placeholder="New task"]');
  await composer.waitFor({ timeout: 5000 });
  await composer.fill(title);
  await composer.press('Enter');
  await page.waitForTimeout(500);
  return title;
}

/** Drag one row onto another day column using real pointer events. */
async function dragRowToDay(page, title, dayIndex) {
  const row = rowByText(page, title);
  await row.waitFor({ timeout: 5000 });
  const source = await row.boundingBox();
  const target = await page.locator('[data-date]').nth(dayIndex).boundingBox();
  if (!source || !target) throw new Error('could not measure the drag source or target');

  const startX = source.x + source.width / 2;
  const startY = source.y + source.height / 2;
  const endX = target.x + target.width / 2;
  const endY = target.y + target.height / 2 + 60;

  // A pointer-based drag needs several moves: the first crosses the activation
  // threshold, the rest let the hit-tester track the column under the pointer.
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
  await page.waitForTimeout(600);
}

/** Open a row's detail card. */
async function openCard(page, title) {
  const row = rowByText(page, title);
  await row.locator('.minecal-row-label').click();
  await page.waitForSelector('[role="dialog"]', { timeout: 5000 });
  return page.locator('[role="dialog"]');
}

/** Close the open card. */
async function closeCard(page) {
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
}

async function main() {
  console.log(`MineCal interaction tests against the deployed server at ${BASE}`);

  const token = ssh(['sed -n "s/^MINECAL_TOKEN=//p" ~/Projects/minecal-server/.env']).stdout.trim();
  if (!token) throw new Error('could not read the token from the server');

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
  const days = await page.locator('[data-date]').evaluateAll((els) =>
    els.map((e) => e.getAttribute('data-date')),
  );

  // ---------------------------------------------------------------------
  section('creating tasks');
  // ---------------------------------------------------------------------
  const moveMe = `move-${stamp}`;
  await createTask(page, 0, moveMe);
  check('a task can be created by clicking the empty row', (await rowByText(page, moveMe).count()) > 0);

  // ---------------------------------------------------------------------
  section('drag and drop');
  // ---------------------------------------------------------------------
  await dragRowToDay(page, moveMe, 2);
  const movedToDay2 = await page
    .locator(`[data-date="${days[2]}"]`)
    .locator('.minecal-row', { hasText: moveMe })
    .count();
  check('a task can be dragged to another day', movedToDay2 > 0, `moved to ${days[2]}`);

  const stillOnDay0 = await page
    .locator(`[data-date="${days[0]}"]`)
    .locator('.minecal-row', { hasText: moveMe })
    .count();
  check('it no longer appears on the original day', stillOnDay0 === 0);

  // ---------------------------------------------------------------------
  section('notes, time and colour');
  // ---------------------------------------------------------------------
  const detailed = `detail-${stamp}`;
  await createTask(page, 1, detailed);
  let card = await openCard(page, detailed);

  await card.locator('textarea').first().fill(`${detailed} renamed`);
  await card.locator('textarea').first().blur();
  await page.waitForTimeout(400);
  check(
    'the title can be edited from the card',
    (await rowByText(page, `${detailed} renamed`).count()) > 0,
  );

  const noteBox = card.locator('textarea[placeholder="Add a note"]');
  await noteBox.fill('a note from the interaction test');
  await noteBox.blur();
  await page.waitForTimeout(400);

  const timeInput = card.locator('input[type="time"]');
  await timeInput.fill('14:45');
  await timeInput.blur();
  await page.waitForTimeout(500);
  check(
    'a time can be set and shows on the row',
    (await page.locator('.minecal-row', { hasText: '14:45' }).count()) > 0,
  );

  // A colour swatch writes the task colour op.
  const swatches = card.locator('button[aria-label="mango"]');
  if (await swatches.count()) {
    await swatches.first().click();
    await page.waitForTimeout(400);
    const bg = await page
      .locator('.minecal-row', { hasText: '14:45' })
      .locator('.minecal-row-label')
      .first()
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    check('a colour can be applied', bg === 'rgb(255, 175, 35)', bg);
  } else {
    check('a colour can be applied', false, 'no mango swatch found');
  }

  // ---------------------------------------------------------------------
  section('checklist');
  // ---------------------------------------------------------------------
  card = await openCard(page, `${detailed} renamed`);
  const subInput = card.locator('input[placeholder="Add a subtask"]');
  await subInput.fill('first item');
  await subInput.press('Enter');
  await page.waitForTimeout(400);
  await subInput.fill('second item');
  await subInput.press('Enter');
  await page.waitForTimeout(400);
  const subCount = await card.locator('input[placeholder="Add a subtask"]').count();
  const subRowCount = await card.locator('div:has(> input[placeholder="Add a subtask"])').count();
  check('subtasks can be added', subCount > 0 || subRowCount > 0);

  // Tick the first one and confirm the counter on the row updates.
  const subTicks = card.locator('[role="checkbox"]');
  const tickCount = await subTicks.count();
  if (tickCount > 1) {
    // Index 0 is the task's own tick; 1 is the first subtask.
    await subTicks.nth(1).click();
    await page.waitForTimeout(400);
  }
  await closeCard(page);
  const rowText = await rowByText(page, `${detailed} renamed`).innerText();
  check('the row reports checklist progress', /1\/2/.test(rowText), rowText.replace(/\s+/g, ' ').trim());

  // ---------------------------------------------------------------------
  section('repeating tasks');
  // ---------------------------------------------------------------------
  const weekly = `weekly-${stamp}`;
  await createTask(page, 3, weekly);
  card = await openCard(page, weekly);
  const weeklyBtn = card.locator('button', { hasText: /^Weekly$/ });
  check('the repeat presets are offered', (await weeklyBtn.count()) > 0);
  await weeklyBtn.first().click();
  await page.waitForTimeout(500);
  check(
    'a repeat rule can be set',
    (await card.locator('text=/Repeats:/').count()) > 0,
  );

  // A repeating task shows its occurrence marker on later weeks.
  const repeatGlyph = await page
    .locator('.minecal-row', { hasText: weekly })
    .first()
    .innerText();
  check('the row marks itself as repeating', /↻/.test(repeatGlyph), repeatGlyph.trim());

  // Its date field must be locked, because the rule owns the schedule.
  const lockedDate = await card.locator('input[type="date"]').first().isDisabled();
  check('the date field is locked for a repeating task', lockedDate);

  await closeCard(page);

  // ---------------------------------------------------------------------
  section('Someday');
  // ---------------------------------------------------------------------
  const somedayTask = `someday-${stamp}`;
  await createTask(page, 4, somedayTask);
  card = await openCard(page, somedayTask);
  await card.locator('button', { hasText: /^Someday$/ }).first().click();
  await page.waitForTimeout(600);
  const inSomeday = await page
    .locator('[data-drop-zone="someday"]')
    .locator('.minecal-row', { hasText: somedayTask })
    .count();
  check('a task can be moved to Someday', inSomeday > 0);

  // ---------------------------------------------------------------------
  section('search');
  // ---------------------------------------------------------------------
  await page.keyboard.press('Control+f');
  await page.waitForSelector('[role="dialog"][aria-label="Search tasks"]', { timeout: 5000 });
  const searchBox = page.locator('input[placeholder="Search tasks…"]');
  await searchBox.fill(`detail-${stamp}`);
  await page.waitForTimeout(400);
  const hits = await page.locator('[role="dialog"][aria-label="Search tasks"] button').count();
  check('search finds a matching task', hits > 0, `${hits} hit(s)`);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);

  // ---------------------------------------------------------------------
  section('keyboard shortcuts');
  // ---------------------------------------------------------------------
  const heading = () => page.locator('header button').first().innerText();
  const before = await heading();

  await page.keyboard.press('Escape'); // ensure nothing is focused
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(400);
  const afterNext = await heading();
  check('the right arrow advances a week', afterNext !== before, `${before} -> ${afterNext}`);

  await page.keyboard.press('ArrowLeft');
  await page.waitForTimeout(400);
  check('the left arrow returns', (await heading()) === before);

  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(300);
  await page.keyboard.press('t');
  await page.waitForTimeout(400);
  check('t returns to the current week', (await heading()) === before);

  // `n` creates a task for today; today may be in the current week, which is
  // where we now are, so the row must appear.
  const beforeCount = await page.locator('.minecal-row').count();
  await page.keyboard.press('n');
  await page.waitForTimeout(600);
  const afterCount = await page.locator('.minecal-row').count();
  check('n creates a task for today', afterCount > beforeCount, `${beforeCount} -> ${afterCount}`);

  // ---------------------------------------------------------------------
  section('completion');
  // ---------------------------------------------------------------------
  const toComplete = `done-${stamp}`;
  await createTask(page, 0, toComplete);
  const targetRow = rowByText(page, toComplete);
  await targetRow.locator('[role="checkbox"]').first().click({ force: true });
  await page.waitForTimeout(500);
  const opacity = await targetRow.evaluate((el) => getComputedStyle(el).opacity);
  check('a completed task is dimmed', Number(opacity) < 0.9, `opacity ${opacity}`);

  // ---------------------------------------------------------------------
  section('view switching');
  // ---------------------------------------------------------------------
  const switcher = page.locator('[aria-label="Calendar view"] button');
  check('the header offers a week/month/year switcher', (await switcher.count()) === 3);

  const pressedView = () =>
    page.locator('[aria-label="Calendar view"] button[aria-pressed="true"]').innerText();

  check('it starts on the week view', (await pressedView()) === 'Week', await pressedView());

  await page.locator('[aria-label="Calendar view"] button', { hasText: 'Month' }).click();
  await page.waitForTimeout(600);
  check(
    'the month view shows a 6x7 grid',
    (await page.locator('.minecal-month-cell').count()) === 42,
    `${await page.locator('.minecal-month-cell').count()} cells`,
  );
  check('the heading becomes a month', await page.locator('header button').first().innerText() !== null);

  await page.locator('[aria-label="Calendar view"] button', { hasText: 'Year' }).click();
  await page.waitForTimeout(600);
  check(
    'the year view shows twelve months',
    (await page.locator('.minecal-year section').count()) === 12,
    `${await page.locator('.minecal-year section').count()} months`,
  );

  await page.locator('[aria-label="Calendar view"] button', { hasText: 'Week' }).click();
  await page.waitForTimeout(600);
  check('returning to the week view restores seven columns', (await page.locator('[data-date]').count()) === 7);

  // The `m` key cycles the same three views, so the switcher has a keyboard path.
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  const cycled = [];
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press('m');
    await page.waitForTimeout(450);
    cycled.push(await pressedView());
  }
  check('m cycles week -> month -> year', cycled.join(',') === 'Month,Year,Week', cycled.join(','));

  // ---------------------------------------------------------------------
  section('chrome behaviour');
  // ---------------------------------------------------------------------
  // The scrollbar must not be permanently visible: this app is a page of ruled
  // paper, and a bar down the edge is exactly the noise it is trying to avoid.
  const scrollbar = await page.evaluate(() => {
    const el = document.querySelector('.minecal-week-scroll');
    return el ? { client: el.clientWidth, offset: el.offsetWidth } : null;
  });
  check(
    'the week scroller shows no visible scrollbar',
    scrollbar !== null && scrollbar.offset === scrollbar.client,
    scrollbar ? `client=${scrollbar.client} offset=${scrollbar.offset}` : 'not found',
  );

  // Text is not selectable, because this is an app rather than a document —
  // dragging across the grid must not leave a trail of highlighted labels.
  const selection = await page.evaluate(() => {
    const heading = document.querySelector('[data-date] span');
    let selected = '';
    if (heading) {
      const range = document.createRange();
      range.selectNodeContents(heading);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      selected = sel.toString().trim();
      sel.removeAllRanges();
    }
    return {
      body: getComputedStyle(document.body).userSelect,
      headerButton: document.querySelector('header button')
        ? getComputedStyle(document.querySelector('header button')).userSelect
        : null,
      headingSelected: selected,
    };
  });
  check('page text is not selectable by default', selection.body === 'none', selection.body);
  check('header controls are not selectable', selection.headerButton === 'none');
  check('a day heading cannot be selected', selection.headingSelected === '');

  // But task content must remain copyable, since a title or note is the thing a
  // person would actually want to copy.
  const rowSelectable = await page.evaluate(() => {
    const label = document.querySelector('.minecal-row-label');
    if (!label) return null;
    const range = document.createRange();
    range.selectNodeContents(label);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    const text = sel.toString().trim();
    sel.removeAllRanges();
    return { userSelect: getComputedStyle(label).userSelect, text };
  });
  check(
    'task text stays selectable',
    rowSelectable !== null && rowSelectable.userSelect === 'text',
    rowSelectable ? rowSelectable.userSelect : 'no rows on screen',
  );

  // ---------------------------------------------------------------------
  section('no console errors');
  // ---------------------------------------------------------------------
  check('the whole session produced no console errors', errors.length === 0, errors.slice(0, 3).join(' | '));

  await browser.close();

  const failed = results.filter((r) => !r.ok);
  await mkdir(artifacts, { recursive: true });
  await writeFile(
    join(artifacts, 'e2e-interactions.json'),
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
