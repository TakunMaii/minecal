/**
 * Identifier generation.
 *
 * IDs are UUIDv7: the first 48 bits are a big-endian millisecond timestamp, so
 * IDs sort chronologically. That makes them pleasant to debug (a task list
 * ordered by id is ordered by creation) and gives SQLite a well-localised
 * B-tree insert pattern instead of random scatter.
 */

const HEX: string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0'),
);

/** Cryptographically random bytes, available in both browsers and Node 26. */
function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  globalThis.crypto.getRandomValues(b);
  return b;
}

/** Generate a new UUIDv7 string. */
export function newId(): string {
  const bytes = randomBytes(16);
  const ts = Date.now();

  // 48-bit big-endian timestamp occupies bytes 0..5.
  bytes[0] = Math.floor(ts / 2 ** 40) & 0xff;
  bytes[1] = Math.floor(ts / 2 ** 32) & 0xff;
  bytes[2] = Math.floor(ts / 2 ** 24) & 0xff;
  bytes[3] = Math.floor(ts / 2 ** 16) & 0xff;
  bytes[4] = Math.floor(ts / 2 ** 8) & 0xff;
  bytes[5] = ts & 0xff;

  // Version 7 in the high nibble of byte 6, RFC 4122 variant in byte 8.
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

  let hex = '';
  for (let i = 0; i < 16; i++) hex += HEX[bytes[i] ?? 0];
  return (
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-` +
    `${hex.slice(16, 20)}-${hex.slice(20)}`
  );
}

/** Short, human-friendly identifier for device registration. */
export function newDeviceId(): string {
  return `dev-${newId().slice(0, 8)}`;
}

/** Timestamp embedded in a UUIDv7, or null when the value is not a v7 UUID. */
export function idTimestamp(id: string): number | null {
  const hex = id.replace(/-/g, '');
  if (hex.length !== 32) return null;
  const hi = Number.parseInt(hex.slice(0, 8), 16);
  const lo = Number.parseInt(hex.slice(8, 12), 16);
  if (Number.isNaN(hi) || Number.isNaN(lo)) return null;
  return hi * 2 ** 16 + lo;
}
