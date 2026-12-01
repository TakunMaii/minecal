/**
 * Fractional ordering for manual task order.
 *
 * Tasks keep the order the user dragged them into. Rather than rewriting the
 * sortOrder of every sibling on each drop (which would generate an op per row),
 * we store a number and insert at the midpoint between the two neighbours. One
 * drag therefore produces exactly one op.
 *
 * Midpoints run out of floating-point precision after roughly 50 consecutive
 * insertions into the same gap. `needsRenormalize` detects that so the caller
 * can respread the affected day; it happens rarely enough to be invisible.
 */

/** Gap below which two sort orders are too close to keep subdividing. */
const MIN_GAP = 1e-6;

/** Sort order for a new item appended after `last`. */
export function orderAfter(last: number | undefined): number {
  return last === undefined ? 1024 : last + 1024;
}

/** Sort order placing an item before `first`. */
export function orderBefore(first: number | undefined): number {
  return first === undefined ? 1024 : first - 1024;
}

/** Sort order placing an item strictly between `before` and `after`. */
export function orderBetween(
  before: number | undefined,
  after: number | undefined,
): number {
  if (before === undefined && after === undefined) return 1024;
  if (before === undefined) return (after as number) - 512;
  if (after === undefined) return before + 512;
  return (before + after) / 2;
}

/** True when two adjacent orders are too close to subdivide any further. */
export function needsRenormalize(a: number, b: number): boolean {
  return Math.abs(b - a) < MIN_GAP;
}

/** Evenly respread `count` items, preserving their relative order. */
export function renormalize(count: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < count; i++) out.push((i + 1) * 1024);
  return out;
}

/**
 * Compute the sort order for an item dropped at `index` within a list whose
 * current orders are `orders` (already in display order, excluding the item).
 */
export function orderForIndex(orders: number[], index: number): number {
  const before = index > 0 ? orders[index - 1] : undefined;
  const after = index < orders.length ? orders[index] : undefined;
  return orderBetween(before, after);
}
