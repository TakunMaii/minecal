#!/usr/bin/env node
/**
 * PWA installability checks.
 *
 * "It is a PWA" is a claim that is easy to assert and easy to get wrong. A
 * manifest that returns HTTP 200 proves nothing: a browser refuses to offer
 * installation unless specific things are true, and each failure mode is silent.
 * This checks the requirements a browser actually enforces, plus the icon
 * geometry that is invisible until someone adds the app to a home screen.
 *
 * What it verifies:
 *   1. The manifest parses, and carries the fields an installable PWA needs:
 *      `name`, `short_name`, `start_url`, `scope`, `display` (standalone or
 *      better), and `background_color`.
 *   2. Every icon the manifest lists actually exists over HTTP, with the size it
 *      claims — a wrong size is rejected and the icon silently dropped.
 *   3. A maskable icon keeps its artwork inside the safe zone: Android crops
 *      maskable icons to the launcher's shape and only the inner 80% diameter is
 *      guaranteed visible.
 *   4. The service worker file is served, and the HTML registers it.
 *   5. The HTML declares a viewport and the iOS home-screen meta tags, which is
 *      the only install path on an iPhone.
 *
 * Run against the deployed server:  node scripts/check-pwa.mjs
 * Or against a local build:         MINECAL_BASE=http://localhost:5199 node scripts/check-pwa.mjs
 */

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '..');

const SSH_HOST = process.env.MINECAL_SSH_HOST ?? 'your-server';
const LOCAL_PORT = 18481;
const BASE = process.env.MINECAL_BASE ?? `http://127.0.0.1:${LOCAL_PORT}`;
const PUBLIC_DIR = join(root, 'packages', 'app', 'public');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  const mark = ok ? '\x1b[32m ok \x1b[0m' : '\x1b[31mFAIL\x1b[0m';
  console.log(`  ${mark} ${name}${detail ? ` — ${detail}` : ''}`);
  return ok;
}
const section = (t) => console.log(`\n${t}`);

function ssh(args) {
  return new Promise((res) => {
    const p = spawn('ssh', ['-o', 'BatchMode=yes', SSH_HOST, ...args], { stdio: 'ignore' });
    p.on('exit', (code) => res(code === 0));
  });
}

async function ensureForward() {
  if (process.env.MINECAL_BASE) return null;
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

/** Decode a PNG's header and, for RGB images, its pixels. */
function decodePng(buffer) {
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let off = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat = [];
  while (off < buffer.length) {
    const len = buffer.readUInt32BE(off);
    const type = buffer.toString('ascii', off + 4, off + 8);
    const data = buffer.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (channels === 0) return { width, height, channels: 0, pixels: null };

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
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[x] = v & 0xff;
    }
  }
  return { width, height, channels, pixels };
}

async function main() {
  console.log(`MineCal PWA installability check against ${BASE}`);

  // ---------------------------------------------------------------- manifest
  section('manifest');
  const manifestRes = await fetch(`${BASE}/manifest.webmanifest`);
  check('the manifest is served', manifestRes.ok, `HTTP ${manifestRes.status}`);

  const contentType = manifestRes.headers.get('content-type') ?? '';
  // Browsers are lenient here, but a wrong type is a common cause of the
  // "install" prompt never appearing, so it is worth asserting.
  check(
    'it is served with a JSON content type',
    /json|manifest/i.test(contentType),
    contentType || '(none)',
  );

  let manifest;
  try {
    manifest = await manifestRes.json();
  } catch (err) {
    check('the manifest parses as JSON', false, String(err));
    return 1;
  }
  check('the manifest parses as JSON', true);

  check('it has a name', typeof manifest.name === 'string' && manifest.name.length > 0, manifest.name);
  check(
    'it has a short_name',
    typeof manifest.short_name === 'string' && manifest.short_name.length > 0,
    manifest.short_name,
  );
  check('it has a start_url', typeof manifest.start_url === 'string', manifest.start_url);
  check('it has a scope', typeof manifest.scope === 'string', manifest.scope);
  check(
    'display is standalone or better',
    ['standalone', 'fullscreen', 'minimal-ui'].includes(manifest.display),
    manifest.display,
  );
  check(
    'it declares a background_color',
    /^#[0-9a-fA-F]{3,8}$/.test(manifest.background_color ?? ''),
    manifest.background_color,
  );
  check(
    'it declares a theme_color',
    /^#[0-9a-fA-F]{3,8}$/.test(manifest.theme_color ?? ''),
    manifest.theme_color,
  );

  // ------------------------------------------------------------------- icons
  section('icons');
  const icons = Array.isArray(manifest.icons) ? manifest.icons : [];
  check('the manifest lists icons', icons.length > 0, `${icons.length} entries`);

  const hasPng192 = icons.some((i) => i.sizes === '192x192');
  const hasPng512 = icons.some((i) => i.sizes === '512x512');
  check('a 192px icon is declared', hasPng192);
  check('a 512px icon is declared', hasPng512);
  check(
    'a maskable icon is declared',
    icons.some((i) => String(i.purpose ?? '').includes('maskable')),
  );

  for (const icon of icons) {
    const url = new URL(icon.src, BASE).href;
    const res = await fetch(url).catch(() => null);
    if (!res || !res.ok) {
      check(`icon ${icon.src} is reachable`, false, res ? `HTTP ${res.status}` : 'fetch failed');
      continue;
    }
    const buf = Buffer.from(await res.arrayBuffer());

    if (icon.type === 'image/svg+xml') {
      const svg = buf.toString('utf8');
      check(`icon ${icon.src} is valid SVG`, svg.includes('<svg') && svg.includes('</svg>'));
      continue;
    }

    let img;
    try {
      img = decodePng(buf);
    } catch (err) {
      check(`icon ${icon.src} is a valid PNG`, false, String(err));
      continue;
    }

    // The declared size must match the real one: a mismatch means the browser
    // rejects the icon, and the install prompt can silently never appear.
    const declared = String(icon.sizes ?? '');
    const actual = `${img.width}x${img.height}`;
    check(
      `icon ${icon.src} matches its declared size (${declared})`,
      declared.split(/\s+/).includes(actual),
      `actually ${actual}`,
    );

    // Maskable safe zone. Android keeps only the inner 80% diameter.
    if (String(icon.purpose ?? '').includes('maskable') && img.pixels) {
      const accent = [0x51, 0x67, 0xf4];
      const at = (x, y) => {
        const i = (y * img.width + x) * img.channels;
        return [img.pixels[i], img.pixels[i + 1], img.pixels[i + 2]];
      };
      const isBackground = (p) =>
        Math.abs(p[0] - accent[0]) < 14 &&
        Math.abs(p[1] - accent[1]) < 14 &&
        Math.abs(p[2] - accent[2]) < 14;

      let minX = Infinity;
      let minY = Infinity;
      let maxX = -1;
      let maxY = -1;
      for (let y = 0; y < img.height; y++) {
        for (let x = 0; x < img.width; x++) {
          if (isBackground(at(x, y))) continue;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
      const safeRadius = img.width * 0.5 * 0.8;
      const worst = Math.max(
        ...[
          [minX, minY],
          [maxX, minY],
          [minX, maxY],
          [maxX, maxY],
        ].map(([x, y]) => Math.hypot(x - img.width / 2, y - img.height / 2)),
      );
      check(
        'the maskable artwork stays inside the safe zone',
        worst <= safeRadius,
        `furthest corner ${worst.toFixed(1)}px vs safe radius ${safeRadius.toFixed(1)}px`,
      );
    }
  }

  // ---------------------------------------------------------- service worker
  section('service worker and install meta');
  const sw = await fetch(`${BASE}/sw.js`).catch(() => null);
  check('the service worker is served', Boolean(sw?.ok), sw ? `HTTP ${sw.status}` : 'fetch failed');
  if (sw?.ok) {
    const body = await sw.text();
    check('it is non-trivial', body.length > 200, `${body.length} bytes`);
    // A service worker that caches the API would corrupt the op log, so the
    // exclusion is a correctness requirement rather than a preference.
    check(
      'it excludes the API from caching',
      body.includes('/api/'),
      'a cached sync response would corrupt local state',
    );
  }

  const html = await fetch(BASE).then((r) => r.text());
  check('the page links the manifest', /rel="manifest"/.test(html));
  check('the page declares a viewport', /name="viewport"/.test(html));
  check(
    'the viewport allows a notched phone to use the full screen',
    /viewport-fit=cover/.test(html),
  );
  check(
    'iOS home-screen meta tags are present',
    /apple-mobile-web-app-capable/.test(html) && /apple-mobile-web-app-title/.test(html),
  );
  check('a theme-color is declared', /name="theme-color"/.test(html));

  // Confirm the local public/ copy matches what is served, so a stale build
  // cannot pass this check while the source has drifted.
  try {
    const local = JSON.parse(readFileSync(join(PUBLIC_DIR, 'manifest.webmanifest'), 'utf8'));
    check(
      'the served manifest matches the source',
      JSON.stringify(local) === JSON.stringify(manifest),
    );
  } catch (err) {
    check('the served manifest matches the source', false, String(err));
  }

  const failed = results.filter((r) => !r.ok);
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
