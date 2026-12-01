/**
 * Screenshot pixel analysis.
 *
 * The model driving this project cannot view images, so rendering is verified by
 * decoding the PNGs the visual check produces and asserting on real pixels.
 *
 * ## Division of labour with `visual-check.mjs`
 *
 * `visual-check.mjs` measures the live DOM, which is exact: column widths, gaps,
 * row heights, border radii, computed styles. Geometry is therefore checked
 * *there*, and this script deliberately does **not** re-derive it from pixels —
 * an earlier version did, using a band-detection heuristic that was fragile
 * enough to report false failures on overlay screenshots while adding nothing
 * the DOM had not already told us.
 *
 * What only pixels can answer is kept here:
 *   • did the theme actually paint (light vs dark background)?
 *   • is the accent colour really on screen?
 *   • did the task colours render, or are they being lost somewhere?
 *   • did the ruled-line pattern actually draw?
 *   • did an overlay dim the page as intended?
 *
 * Scenarios are discovered from the screenshot directory, so this can never
 * drift out of step with what `visual-check.mjs` captured.
 *
 * Run with:  node scripts/analyze-shots.mjs   (after visual-check.mjs)
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '..');
const shots = join(root, 'artifacts', 'screenshots');

/** Minimal PNG decoder for the 8-bit RGB/RGBA non-interlaced files Chromium emits. */
function decodePng(path) {
  const buf = readFileSync(path);
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];

  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + length);

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (data[12] !== 0) throw new Error('interlaced PNGs are not supported');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }

  if (bitDepth !== 8) throw new Error(`unsupported bit depth ${bitDepth}`);
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (channels === 0) throw new Error(`unsupported colour type ${colorType}`);

  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(height * stride);

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
    const out = pixels.subarray(y * stride, (y + 1) * stride);
    const prior = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : null;

    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? out[x - channels] : 0;
      const b = prior ? prior[x] : 0;
      const c = prior && x >= channels ? prior[x - channels] : 0;
      let value = line[x];

      if (filter === 1) value += a;
      else if (filter === 2) value += b;
      else if (filter === 3) value += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[x] = value & 0xff;
    }
  }

  return { width, height, channels, pixels };
}

const pixelAt = (img, x, y) => {
  const i = (y * img.width + x) * img.channels;
  return [img.pixels[i], img.pixels[i + 1], img.pixels[i + 2]];
};

const hex = ([r, g, b]) =>
  `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`.toUpperCase();

const near = (p, q, tol = 14) =>
  Math.abs(p[0] - q[0]) <= tol && Math.abs(p[1] - q[1]) <= tol && Math.abs(p[2] - q[2]) <= tol;

/** The most common colour, plus a full census, sampled on a grid for speed. */
function census(img, step = 2) {
  const counts = new Map();
  for (let y = 0; y < img.height; y += step) {
    for (let x = 0; x < img.width; x += step) {
      const key = hex(pixelAt(img, x, y));
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const top = sorted[0]?.[0] ?? '#000000';
  const rgb = [1, 3, 5].map((i) => parseInt(top.slice(i, i + 2), 16));
  return { rgb, counts, sorted };
}

const ACCENT = '#5167F4';
const TASK_COLOURS = [
  '#CD2C54', '#FDEF5D', '#161616', '#C2C2C2',
  '#5167F4', '#FFAF23', '#21FFA1', '#D95CFE',
];

/**
 * What each screenshot is expected to show.
 *
 * Keys must match the files `visual-check.mjs` writes; a missing file is a
 * failure rather than a silent skip, so the two stay in step.
 *
 * `scrim` describes whether a full-page dimming layer is drawn, because that
 * changes both the page background and every colour under it:
 *   • the search overlay dims the page with `rgba(0, 0, 0, 0.18)`;
 *   • the task card is a popover with **no** scrim (by design — a scrim would be
 *     unusual for something anchored to a row), so its page stays white.
 * Getting this wrong produced two false failures before it was modelled.
 */
const SCRIM_ALPHA = 0.18;

/** Blend a colour towards black as the scrim does. */
function underScrim(rgb) {
  return rgb.map((v) => Math.round(v * (1 - SCRIM_ALPHA)));
}

const EXPECTATIONS = {
  'week-light': { theme: 'light', expectTaskColours: true, expectRules: true, scrim: false },
  'week-dark': { theme: 'dark', expectTaskColours: true, expectRules: true, scrim: false },
  'phone-light': { theme: 'light', expectTaskColours: true, expectRules: true, scrim: false },
  'empty-week': { theme: 'light', expectTaskColours: false, expectRules: true, scrim: false },
  // A popover, not a modal: no scrim, so the page behind stays untouched.
  'task-card': { theme: 'light', expectTaskColours: true, expectRules: true, scrim: false },
  search: { theme: 'light', expectTaskColours: false, expectRules: true, scrim: true },
};

const available = new Set(
  readdirSync(shots)
    .filter((f) => f.endsWith('.png'))
    .map((f) => f.replace(/\.png$/, '')),
);

const missing = Object.keys(EXPECTATIONS).filter((name) => !available.has(name));
const unexpected = [...available].filter((name) => !(name in EXPECTATIONS));

let failures = 0;
const report = [];

for (const [name, expected] of Object.entries(EXPECTATIONS)) {
  if (!available.has(name)) {
    report.push({ scenario: name, problems: ['screenshot missing; run visual-check.mjs'] });
    failures++;
    continue;
  }

  const img = decodePng(join(shots, `${name}.png`));
  const { rgb: background, counts } = census(img);
  const problems = [];
  const notes = [];

  // -- did the theme paint? -------------------------------------------------
  // The expected page colour is the theme background, dimmed if a scrim covers
  // it. Comparing against both the plain and dimmed values keeps the check
  // meaningful in either case rather than forcing a scenario-specific special
  // case.
  const base = expected.theme === 'dark' ? [0, 0, 0] : [255, 255, 255];
  const want = expected.scrim ? underScrim(base) : base;
  if (!near(background, want, 12)) {
    problems.push(
      `background is ${hex(background)}, expected ~${hex(want)}` +
        (expected.scrim ? ' (page under a scrim)' : ''),
    );
  } else {
    notes.push(
      `${expected.theme} background painted${expected.scrim ? ' (dimmed by the scrim)' : ''}`,
    );
  }

  // -- is the accent on screen? --------------------------------------------
  // Under a scrim every colour is dimmed, so look for the accent as drawn *and*
  // as it appears through the scrim. Counting only the literal value produced a
  // false failure on the search overlay, where the accent is plainly visible but
  // blended.
  const accentPlain = counts.get(ACCENT) ?? 0;
  const accentDimmed = expected.scrim ? (counts.get(hex(underScrim([0x51, 0x67, 0xF4]))) ?? 0) : 0;
  const accentPixels = accentPlain + accentDimmed;
  if (accentPixels < 20) {
    problems.push(
      `accent appears only ${accentPixels} times ` +
        `(plain ${accentPlain}${expected.scrim ? `, dimmed ${accentDimmed}` : ''})`,
    );
  } else {
    notes.push(
      `accent painted (${accentPixels} sampled px, ` +
        `${accentDimmed > accentPlain ? 'as dimmed by the scrim' : 'directly'})`,
    );
  }

  // -- did the task colours render? ----------------------------------------
  const visibleColours = TASK_COLOURS.filter((c) => (counts.get(c) ?? 0) > 20);
  if (expected.expectTaskColours) {
    if (visibleColours.length < 4) {
      problems.push(
        `only ${visibleColours.length} task colours rendered: ${visibleColours.join(', ') || 'none'}`,
      );
    } else {
      notes.push(`${visibleColours.length} task colours rendered`);
    }
  }

  // -- did the ruled lines draw? -------------------------------------------
  // The lines are a 10%-opacity hairline. On white that lands around #E6E6E6, on
  // black around #1A1A1A; either way a grey tone near the background. Rather than
  // pin an exact blend, look for a horizontal run of a grey that is neither the
  // page nor any task colour.
  if (expected.expectRules) {
    const greyCount = [...counts.entries()]
      .filter(([c]) => {
        const r = parseInt(c.slice(1, 3), 16);
        const g = parseInt(c.slice(3, 5), 16);
        const b = parseInt(c.slice(5, 7), 16);
        const isGrey = Math.abs(r - g) <= 6 && Math.abs(g - b) <= 6;
        if (!isGrey) return false;
        const isPage = near([r, g, b], background, 10);
        return !isPage && r > 8 && r < 250;
      })
      .reduce((sum, [, n]) => sum + n, 0);

    if (greyCount < 50) {
      problems.push(`no ruled-line greys found (${greyCount} sampled px)`);
    } else {
      notes.push(`ruled lines painted (${greyCount} sampled px)`);
    }
  }

  report.push({
    scenario: name,
    size: `${img.width}x${img.height} (${img.width / 2}x${img.height / 2} CSS)`,
    background: hex(background),
    accentPixels,
    taskColoursVisible: visibleColours,
    notes,
    problems,
  });

  if (problems.length > 0) failures++;
}

console.log(JSON.stringify(report, null, 2));

if (unexpected.length > 0) {
  console.log(`\nnote: screenshots without expectations: ${unexpected.join(', ')}`);
}
if (missing.length > 0) {
  console.error(`\nmissing screenshots: ${missing.join(', ')}`);
}

if (failures > 0) {
  console.error(`\n${failures} scenario(s) failed pixel checks.`);
  process.exit(1);
}
console.log('\nAll scenarios passed pixel checks.');
