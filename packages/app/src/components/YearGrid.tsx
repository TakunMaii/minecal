/**
 * The year view.
 *
 * Twelve months at a glance, each reduced to per-day density rather than a list
 * of titles. At this zoom a title would be unreadable at any font size, and the
 * useful question is "when was I busy" rather than "what exactly was it". Click a
 * month to open it, where the titles are legible.
 *
 * Density is shown two ways, because colour alone excludes people who cannot
 * distinguish it: a shade, and the count on hover.
 */

import { toUTC, weekdayHeadings } from '@minecal/shared';

import { RADIUS, TYPE } from '../design/tokens.ts';
import type { YearView as YearViewModel } from '../view/view-model.ts';

export interface YearGridProps {
  view: YearViewModel;
  weekStartsOn: number;
  /** Open a month in the month view. */
  onOpenMonth(month: string): void;
  /** Open a specific day in the week view. */
  onOpenDay(date: string): void;
}

/** Background tint for a day with `count` tasks. */
function densityShade(count: number): string {
  if (count <= 0) return 'transparent';
  if (count === 1) return 'color-mix(in srgb, var(--primary-accent) 22%, transparent)';
  if (count === 2) return 'color-mix(in srgb, var(--primary-accent) 45%, transparent)';
  if (count <= 4) return 'color-mix(in srgb, var(--primary-accent) 68%, transparent)';
  return 'var(--primary-accent)';
}

export function YearGrid({ view, weekStartsOn, onOpenMonth, onOpenDay }: YearGridProps) {
  // One narrow label per column, single letters so they fit above a month grid.
  const headings = weekdayHeadings(weekStartsOn, false);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', paddingBottom: 24 }}>
      <div
        className="minecal-year"
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))',
          gap: 20,
        }}
      >
      {view.months.map((month) => {
        // Lay the month out as whole weeks so the weekday columns line up down
        // the year. Computed here rather than stored, because it is a pure
        // function of the month and the week start.
        const first = `${month.month}-01`;
        const firstDow = toUTC(first).getUTCDay();
        const lead = (firstDow - weekStartsOn + 7) % 7;
        const daysInMonth = new Date(
          Date.UTC(Number(month.month.slice(0, 4)), Number(month.month.slice(5, 7)), 0),
        ).getUTCDate();
        const cells: (string | null)[] = [];
        for (let i = 0; i < lead; i++) cells.push(null);
        for (let d = 1; d <= daysInMonth; d++) {
          cells.push(`${month.month}-${String(d).padStart(2, '0')}`);
        }
        while (cells.length % 7 !== 0) cells.push(null);

        return (
          <section key={month.month} style={{ minWidth: 0 }}>
            <button
              type="button"
              onClick={() => onOpenMonth(month.month)}
              title={`Open ${month.label} ${view.year}`}
              style={{
                display: 'flex',
                alignItems: 'baseline',
                gap: 6,
                marginBottom: 6,
                width: '100%',
                textAlign: 'left',
              }}
            >
              <span
                style={{
                  fontSize: TYPE.sm.size,
                  lineHeight: `${TYPE.sm.lineHeight}px`,
                  fontWeight: 600,
                }}
              >
                {month.label}
              </span>
              <span
                style={{
                  fontSize: TYPE.micro.size,
                  color: 'var(--text-muted)',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {month.total > 0 ? `${month.total}` : ''}
              </span>
            </button>

            {/* This month's own weekday heading, so it is always aligned with the
                grid directly beneath it — a single heading row for the whole year
                would only line up with the first month. */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(7, 1fr)',
                gap: 2,
                marginBottom: 2,
              }}
            >
              {headings.map((label, column) => (
                <span
                  key={`${label}-${column}`}
                  style={{
                    textAlign: 'center',
                    fontSize: TYPE.micro.size,
                    lineHeight: `${TYPE.micro.lineHeight}px`,
                    color: 'var(--text-faint)',
                    textTransform: 'uppercase',
                  }}
                >
                  {label}
                </span>
              ))}
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(7, 1fr)',
                gap: 2,
              }}
            >
              {cells.map((date, index) => {
                if (date === null) {
                  return <span key={`pad-${index}`} aria-hidden="true" />;
                }
                const count = month.counts.get(date) ?? 0;
                const dayNumber = Number(date.slice(8, 10));
                return (
                  <button
                    key={date}
                    type="button"
                    onClick={() => onOpenDay(date)}
                    title={
                      count > 0
                        ? `${date} — ${count} task${count === 1 ? '' : 's'}`
                        : date
                    }
                    style={{
                      aspectRatio: '1',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      borderRadius: RADIUS.s / 2,
                      background: densityShade(count),
                      // Text on the darkest shade must invert to stay legible.
                      color: count >= 5 ? 'var(--primary-background)' : 'var(--primary-text)',
                      fontSize: TYPE.micro.size,
                      lineHeight: `${TYPE.micro.lineHeight}px`,
                      fontVariantNumeric: 'tabular-nums',
                      opacity: count === 0 ? 0.55 : 1,
                    }}
                  >
                    {dayNumber}
                  </button>
                );
              })}
            </div>
          </section>
        );
      })}
      </div>
    </div>
  );
}
