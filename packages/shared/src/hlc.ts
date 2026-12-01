/**
 * Hybrid Logical Clock (HLC).
 *
 * MineCal resolves conflicts by last-writer-wins, so the ordering of writes
 * decides the outcome. Raw wall-clock time is not good enough: a laptop that
 * was asleep, or whose clock drifted, would otherwise silently win or lose
 * every conflict. An HLC keeps a physical component (so timestamps stay
 * meaningful to humans) but is guaranteed monotonic and causally consistent —
 * if device A sees a write from device B, A's next write sorts after it.
 *
 * The value is packed into a single JavaScript number so it can travel as plain
 * JSON and be compared with `<`:
 *
 *     ts = wallMilliseconds * 1024 + counter        counter ∈ [0, 1023]
 *
 * `wall * 1024` stays below `Number.MAX_SAFE_INTEGER` (9.007e15) until roughly
 * the year 2255, which is comfortably beyond this application's lifetime.
 */

export const HLC_COUNTER_BITS = 10;
export const HLC_COUNTER_MAX = (1 << HLC_COUNTER_BITS) - 1; // 1023

export interface HlcState {
  /** Physical component, in milliseconds since the Unix epoch. */
  wall: number;
  /** Logical counter disambiguating writes inside the same millisecond. */
  counter: number;
}

/** Unpack a packed timestamp into its physical and logical parts. */
export function unpack(ts: number): HlcState {
  const wall = Math.floor(ts / (HLC_COUNTER_MAX + 1));
  return { wall, counter: ts - wall * (HLC_COUNTER_MAX + 1) };
}

/** Pack a physical/logical pair into a single comparable number. */
export function pack(state: HlcState): number {
  return state.wall * (HLC_COUNTER_MAX + 1) + state.counter;
}

/**
 * A clock owned by one device. Not safe for concurrent use across threads, but
 * JavaScript is single-threaded per context, which is all we need.
 */
export class Hlc {
  private wall = 0;
  private counter = 0;

  /** Seed from an existing maximum so a restored client does not go backwards. */
  constructor(seed?: number) {
    if (seed !== undefined && Number.isFinite(seed) && seed > 0) {
      const s = unpack(seed);
      this.wall = s.wall;
      this.counter = s.counter;
    }
  }

  /** Timestamp for a new local write. Always strictly greater than the last. */
  next(now: number = Date.now()): number {
    if (now > this.wall) {
      this.wall = now;
      this.counter = 0;
    } else {
      this.counter += 1;
      if (this.counter > HLC_COUNTER_MAX) {
        this.wall += 1;
        this.counter = 0;
      }
    }
    return pack({ wall: this.wall, counter: this.counter });
  }

  /**
   * Fold in a timestamp observed from another device, so that any write made
   * afterwards sorts after it. Returns the merged timestamp.
   */
  observe(remoteTs: number, now: number = Date.now()): number {
    const r = unpack(remoteTs);
    const maxWall = Math.max(now, this.wall, r.wall);

    let counter: number;
    if (maxWall === this.wall && maxWall === r.wall) {
      counter = Math.max(this.counter, r.counter) + 1;
    } else if (maxWall === this.wall) {
      counter = this.counter + 1;
    } else if (maxWall === r.wall) {
      counter = r.counter + 1;
    } else {
      counter = 0;
    }

    if (counter > HLC_COUNTER_MAX) {
      this.wall = maxWall + 1;
      this.counter = 0;
    } else {
      this.wall = maxWall;
      this.counter = counter;
    }
    return pack({ wall: this.wall, counter: this.counter });
  }

  /** Current packed value without advancing the clock. */
  peek(): number {
    return pack({ wall: this.wall, counter: this.counter });
  }
}
