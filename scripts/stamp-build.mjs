#!/usr/bin/env node
/**
 * Write a build stamp listing the frontend files whose names never change.
 *
 * Vite hashes the JavaScript and CSS, so a change to those is visible in the
 * filename. Icons, the manifest, the service worker and index.html keep their
 * names, so nothing in the filename reveals that they changed — and an artifact
 * built before the edit would look current.
 *
 * The stamp records each such file with its size and a short hash. It travels
 * inside the built frontend, so a desktop binary carries it too, letting
 * `verify-artifacts.sh` prove an artifact was built after the last edit to any of
 * them.
 *
 * Run automatically by `npm run build -w @minecal/app`.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const dist = join(root, 'packages', 'app', 'dist');

const NAMES = ['index.html', 'manifest.webmanifest', 'sw.js', 'icon.svg', 'icon-192.png', 'icon-512.png', 'icon-512-maskable.png'];

const lines = [];
for (const name of NAMES) {
  const path = join(dist, name);
  if (!existsSync(path)) continue;
  const bytes = readFileSync(path);
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  lines.push(`${name}\t${bytes.length}\t${hash}`);
}

writeFileSync(join(dist, '.build-stamp'), lines.join('\n') + '\n');
console.log(`stamped ${lines.length} fixed-name files`);
