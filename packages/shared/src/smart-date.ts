/**
 * Smart date recognition.
 *
 * Types a time out of a task title so the user never has to open a picker for
 * the common case: "9:30 Standup" becomes a 09:30 task titled "Standup".
 *
 * The interesting part is what it deliberately *refuses* to match. A naive
 * regex grabs the wrong number constantly, so the rules below mirror the
 * behaviour Tweek documents:
 *
 *   matches      "9:30 Standup" · "Lunch 12:00" · "Call mom at 5pm"
 *                "Dentist at 3:15 pm" · "14:00-15:00 Team sync" (start time)
 *   ignores      "Submit report by 18:00"   — a deadline, not a start time
 *                "Run till 6pm"             — same
 *                "Buy 2 tickets"            — a bare number is not a time
 *                "Call 5-10 minutes"        — a range of durations
 *                "Mom's birthday 12.05"     — a date
 *                "Standup 9:30 notes"       — a time in the middle
 *                "9:30"                     — a title that is only a time
 */

export interface SmartTime {
  /** Extracted `HH:mm`. */
  time: string;
  /** Title with the recognised time removed. */
  title: string;
  /** When the input carried a start–end range, the end time. */
  endTime?: string;
}

/** Words that mark a deadline rather than a start, so we leave them alone. */
const DEADLINE_MARKERS = /\b(by|before|until|till|due|deadline|no later than)\s*$/i;

/** `9:30`, `09:30` — a colon-separated clock time. */
const CLOCK = /(\d{1,2}):(\d{2})/;

/** `5pm`, `5 pm`, `11am`. */
const AMPM = /(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i;

/** A start–end range, e.g. `14:00-15:00`, `9:30 – 10:30` or `9-5pm`. */
const RANGE =
  /(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*[-–—]\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i;

/** A bare number range such as "5-10 minutes": not a time, must not match. */
const DURATION_RANGE = /\b\d+\s*[-–—]\s*\d+\s*(min|mins|minutes|hours?|hrs?|days?)\b/i;

/** Looks like a calendar date rather than a clock time. */
const DATE_LIKE = /\b\d{1,2}[./]\d{1,2}([./]\d{2,4})?\b/;

function toHHmm(h: number, m: number, meridiem?: string): string | null {
  let hour = h;
  if (meridiem) {
    const pm = meridiem.toLowerCase() === 'pm';
    if (hour < 1 || hour > 12) return null;
    if (pm && hour !== 12) hour += 12;
    if (!pm && hour === 12) hour = 0;
  }
  if (hour > 23 || m > 59) return null;
  return `${String(hour).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Try to pull a time out of a task title.
 * Returns null when there is nothing to recognise, or when matching would be
 * more annoying than helpful.
 */
export function extractSmartTime(input: string): SmartTime | null {
  const raw = input.trim();
  if (raw.length === 0) return null;

  // A bare number range like "5-10 minutes" is a duration; never a time.
  if (DURATION_RANGE.test(raw)) return null;

  // An explicit start–end range wins, and we take the start time.
  const range = RANGE.exec(raw);
  if (range) {
    const startHour = Number(range[1]);
    const endHour = Number(range[4]);
    const startMeridiemRaw: string | undefined = range[3] ?? undefined;
    const endMeridiem: string | undefined = range[6] ?? undefined;

    // A bare numeric range such as "1-2" or "Plan 3-4" is far more likely to be
    // prose than a time range. Require a colon or a meridiem on at least one
    // side before treating it as one.
    const hasClockDetail =
      range[2] !== undefined || range[3] !== undefined ||
      range[5] !== undefined || range[6] !== undefined;
    if (hasClockDetail) {
      // "9-5pm" carries a single meridiem that applies to both ends, with the
      // usual convention that a larger start hour wraps back to the morning.
      let startMeridiem = startMeridiemRaw;
      if (!startMeridiem && endMeridiem) {
        startMeridiem = endMeridiem === 'pm' && startHour > endHour ? 'am' : endMeridiem;
      }

      const start = toHHmm(startHour, Number(range[2] ?? '0'), startMeridiem);
      const end = toHHmm(endHour, Number(range[5] ?? '0'), endMeridiem);

      if (start && end) {
        const startIndex = range.index;
        const endIndex = range.index + range[0].length;
        // Only accept a range at the start or the end of the title, never buried
        // in the middle, where it is far more likely to be prose.
        const before = raw.slice(0, startIndex).trim();
        const after = raw.slice(endIndex).trim();
        if (before.length === 0 || after.length === 0) {
          return {
            time: start,
            endTime: end,
            title: (before || after).trim() || raw,
          };
        }
      }
    }
  }

  // Otherwise consider a plain clock time or an am/pm time.
  let candidates: { index: number; length: number; time: string }[] = [];

  const clock = CLOCK.exec(raw);
  if (clock) {
    const t = toHHmm(Number(clock[1]), Number(clock[2]));
    if (t) candidates.push({ index: clock.index, length: clock[0].length, time: t });
  }

  const ampm = AMPM.exec(raw);
  if (ampm) {
    const t = toHHmm(Number(ampm[1]), Number(ampm[2] ?? '0'), ampm[3]);
    if (t) {
      const start = ampm.index;
      const end = ampm.index + ampm[0].length;
      // An am/pm match covers a bare clock match at the same spot. Drop the
      // bare one, otherwise "3:15 pm" would be read as 03:15 rather than 15:15.
      candidates = candidates.filter((c) => c.index < start || c.index >= end);
      candidates.push({ index: start, length: ampm[0].length, time: t });
    }
  }

  if (candidates.length === 0) return null;

  // Prefer the earliest match so "Call at 5pm" does not jump to a later number.
  candidates.sort((a, b) => a.index - b.index);
  const hit = candidates[0];
  if (!hit) return null;

  const before = raw.slice(0, hit.index);
  const after = raw.slice(hit.index + hit.length);

  // A date such as "12.05" must not be read as a time.
  if (DATE_LIKE.test(raw)) {
    const dm = DATE_LIKE.exec(raw);
    if (dm && hit.index >= dm.index && hit.index < dm.index + dm[0].length) return null;
  }

  // Reject deadlines: "Submit report by 18:00".
  if (DEADLINE_MARKERS.test(before)) return null;

  // A time must sit at the start or the end of the title. A time in the middle
  // ("Standup 9:30 notes") is usually not meant as a time at all.
  const beforeText = before.trim();
  const afterText = after.trim();
  const atStart = beforeText.length === 0;
  const atEnd = afterText.length === 0;
  if (!atStart && !atEnd) return null;

  // A title that is nothing but a time has no task in it; treat the whole thing
  // as a title instead of consuming it.
  if (atStart && atEnd) return null;

  // Strip a trailing connector left behind, e.g. "Call mom at" -> "Call mom".
  let title = atStart ? afterText : beforeText;
  title = title.replace(/\s+(at|@|from|on)$/i, '').trim();
  if (title.length === 0) return null;

  return { time: hit.time, title };
}

/**
 * Apply smart time recognition to a title, returning both the cleaned title and
 * the recognised time. Convenience wrapper for the task editor.
 */
export function parseTitleWithTime(input: string): { title: string; time: string | null } {
  const hit = extractSmartTime(input);
  if (!hit) return { title: input.trim(), time: null };
  return { title: hit.title, time: hit.time };
}
