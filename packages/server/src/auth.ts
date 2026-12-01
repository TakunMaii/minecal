/**
 * Authentication.
 *
 * A single long-lived bearer token, compared in constant time. The threat model
 * is "one person, a handful of their own devices, reachable from the public
 * internet through a tunnel", so the requirement is narrow: an attacker must not
 * be able to guess the token, and must not be able to learn it by measuring how
 * long a comparison takes.
 *
 * A token in a header is used rather than a cookie because the native clients
 * have no cookie jar, and because a bearer token is immune to CSRF by
 * construction — a browser will not attach it to a cross-site request.
 */

import { timingSafeEqual } from 'node:crypto';

/** Compare two strings without leaking their contents through timing. */
export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  // timingSafeEqual requires equal lengths. Comparing a hash of each side would
  // work too, but length differences are not secret here, so an early return is
  // fine and keeps the comparison constant-time for equal-length inputs.
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Extract a bearer token from an Authorization header. */
export function bearerFrom(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() ?? null;
}

/**
 * Check a request's credentials against the configured token.
 * Returns null when the request is allowed, or an error message when it is not.
 */
export function authorize(
  header: string | undefined,
  queryToken: string | undefined,
  expected: string,
): string | null {
  const presented = bearerFrom(header) ?? queryToken ?? null;
  if (presented === null) return 'missing credentials';
  if (!safeEqual(presented, expected)) return 'invalid credentials';
  return null;
}

/** Generate a fresh, high-entropy token. */
export function generateToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
}
